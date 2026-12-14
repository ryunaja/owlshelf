/**
 * audit.ts — the consistency audit's local half (§6.6).
 *
 * Determinism makes a cross-check redundant in theory and mandatory in
 * practice: the stored-conflict-flag bug was divergence by construction,
 * exactly the class a runtime audit exists to catch. The audit is the
 * production twin of Gate B's property tests — the tests prove the reducer
 * before shipping, the audit catches whatever the tests missed.
 *
 * This module is the LOCAL side only: what to digest, and what a disagreement
 * means. Sending and receiving live in `sync.ts`.
 */

import type { OwlshelfDB } from "./db";
import { auditDigest, type AuditRow } from "./canonical";
import { ROW_TABLES, type Room, type RowTable } from "./stores";

/** The three row tables, in the shape the digest wants. */
interface DigestibleRow {
  id: string;
  winner?: string;
  deletedAt?: number | null;
}

async function rowsOf(
  db: OwlshelfDB,
  table: RowTable,
  roomId: string,
): Promise<DigestibleRow[]> {
  // Profiles are keyed by roomId; every other row carries `profileId`
  // (reduce.ts sets it from the op's roomId, and it is never payload-writable).
  if (table === "profiles") {
    const row = await db.profiles.get(roomId);
    return row ? [row] : [];
  }
  if (table === "locations") {
    return db.locations.where("profileId").equals(roomId).toArray();
  }
  return db.items.where("profileId").equals(roomId).toArray();
}

/**
 * Every row in the room, tombstoned or not.
 *
 * Tombstones are INCLUDED: a device that dropped a tombstone and one that kept
 * it have different state, and a visible-rows-only digest would call them
 * converged. `deletedAt` is part of the tuple for the same reason.
 */
export async function collectAuditRows(
  db: OwlshelfDB,
  roomId: string,
): Promise<AuditRow[]> {
  const rows: AuditRow[] = [];
  for (const table of ROW_TABLES) {
    for (const row of await rowsOf(db, table, roomId)) {
      rows.push({
        table,
        rowId: row.id,
        winner: row.winner ?? null,
        deletedAt: row.deletedAt ?? null,
      });
    }
  }
  return rows;
}

/**
 * Per-author ADOPTED depth: how far into each author's history this device has
 * got. The same map the audit advertises as `highWater`, computed in one place
 * so the two can never disagree.
 *
 * audit-4 R4-P2-5 added a log-shaped input to the digest because a rows-only
 * digest made two devices with different `pending` depths agree while their
 * derived conflict lists differed. The original implementation counted the ops
 * in `ops` — and compaction invalidated that: pruning means a device that has
 * compacted holds only the retained tail (say 200 of an author's 20 000) while
 * a device that has not holds all 20 000. Two healthy, fully converged devices
 * would then produce different digests with identical high-water marks, which is
 * rung 2's signature (`rebuild`) — so every audit between them would raise
 * `attention` forever, on a room with nothing wrong with it.
 *
 * The adopted cursor is the same quantity measured the only way pruning cannot
 * change: "how much of this author's history do I know". The stored log is a
 * cache of what this device can SERVE, and its size is exactly what §15.2 lets
 * compaction vary per device.
 */
export function adoptedByAuthor(room: Room, deviceId: string): Record<string, number> {
  return { ...room.cursorIn, [deviceId]: room.nextAuthorSeq - 1 };
}

/**
 * This device's view of the room, as one digest.
 *
 * Takes the room it already read rather than re-reading it: the caller has just
 * built `adoptedByAuthor(room, deviceId)` for the message, and a digest computed
 * against a SECOND read could describe a state the message does not.
 */
export async function localAuditDigest(
  db: OwlshelfDB,
  room: Room,
  deviceId: string,
): Promise<string> {
  return auditDigest(await collectAuditRows(db, room.roomId), adoptedByAuthor(room, deviceId));
}

// ─── The repair ladder ─────────────────────────────────────────────────────

export type AuditAction = "agree" | "catchup" | "rebuild";

export interface AuditView {
  digest: string;
  highWater: Record<string, number>;
}

function sameHighWater(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * What a digest disagreement means — never voting, never blind overwrite.
 *
 * Rung 1: the high-water marks differ, so a device is BEHIND, not divergent.
 * Normal catch-up fills it. This is the common case by a wide margin.
 *
 * Rung 2: the op sets are identical and the digests still differ, so the
 * reducer is non-deterministic — a bug, not a sync problem. The repair is a
 * deterministic rebuild (rows are a pure function of the log), and the durable
 * fix is a reducer release, otherwise the next op re-diverges the devices.
 */
export function auditMismatchAction(mine: AuditView, theirs: AuditView): AuditAction {
  if (mine.digest === theirs.digest) return "agree";
  if (!sameHighWater(mine.highWater, theirs.highWater)) return "catchup";
  return "rebuild";
}
