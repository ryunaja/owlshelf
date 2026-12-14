/**
 * blobGc.ts — reclaim the media nothing points at any more (§8.2, §15.11).
 *
 * A room's `files` store accumulates every blob ever stored: photos of deleted
 * items, blobs orphaned when a row was pointed at a new image, media from a
 * member who left. `collectExportBlobs` already computes the *same* reachability
 * question for a backup — this module is the deletion side of it, with the plan's
 * gate in front.
 *
 * ── The gate, and why it is not optional ─────────────────────────────────
 *
 * §15.11: "GC may run only after a catch-up end digest verifies AND the SETTLE
 * window passes, at most once per 24h." Deleting a blob is the one operation in
 * this app that cannot be undone by a later message: a pruned op can be re-served
 * from a snapshot, a lost row re-derived from the log, but a deleted photograph
 * is gone on every device that had not fetched it. The gate is a claim about
 * KNOWLEDGE — "I have compared my state with a peer's and the comparison
 * verified" — not a delay for its own sake.
 *
 * The caller owns the first half: only `SyncEngine`'s settle handler knows a
 * digest verified and SETTLE passed, and it calls this module from there
 * (`onCatchupComplete`). The second half — once per 24 h — lives here, because it
 * is a property of the room's record, not of the session.
 *
 * ── Reachability, and the one trade §8.2 accepts ─────────────────────────
 *
 * A hash survives if any of these names it:
 *
 *   - a live or tombstoned ROW (profiles, locations, items),
 *   - a RETAINED op — an op's payload is the row content at that moment, and a
 *     peer replaying from inside the tail will materialise it,
 *   - the SNAPSHOT (`mediaRefs`), which is the only record of the covered
 *     prefix once its ops are pruned.
 *
 * The union is what makes this safe without a per-row reference count. What it
 * does not cover is a peer holding a row this device has already overwritten: its
 * older row names a hash the winner no longer mentions, and if that op has been
 * pruned the blob is collectable here. The peer then asks for a hash nobody holds
 * and gets the existing "not held" answer. That is the trade compaction makes —
 * reclaiming bytes requires forgetting the superseded versions — and it is why
 * the gate above is strict: GC runs only on a state a peer has confirmed.
 */

import type { OwlshelfDB } from "./db";
import { referencedBlobHashes } from "./exportBlobs";

/** §15.11's cadence. Not a grace period for a single blob — the whole room. */
export const BLOB_GC_INTERVAL = 24 * 60 * 60 * 1000;

/** `meta` key prefix. Per room, because the floor is per room. */
export const BLOB_GC_PREFIX = "gc:blobs:";

export interface BlobGcOptions {
  now?: () => number;
  /** Run even when the room was collected less than `interval` ago. */
  force?: boolean;
  /** Override §15.11's cadence (tests). */
  interval?: number;
  /**
   * Hashes something outside this module is holding — an export in progress, a
   * transfer being streamed — and which must not be collectable.
   *
   * Supplied by the CALLER rather than read from a module-global registry on
   * purpose: the three readers in this tree (`serveBlob`, `backupExport`,
   * `handleFileChunk`) all materialise their bytes before their first await that
   * could yield here, so none of them needs a hold today, and a registry with no
   * producers is a place for the next reader to forget. The parameter is where a
   * streaming exporter (7a's >200 MB case) plugs in when it needs one.
   */
  held?: ReadonlySet<string>;
}

export interface BlobGcResult {
  ran: boolean;
  /** Why not, when it did not. */
  reason?: "not-due";
  /** Blob rows deleted. */
  deleted: number;
  /** Plaintext bytes reclaimed. */
  bytes: number;
  /** Blob rows kept because something still names them. */
  kept: number;
}

/** The `meta` key holding a room's last successful sweep. */
export function blobGcKey(roomId: string): string {
  return `${BLOB_GC_PREFIX}${roomId}`;
}

/**
 * Every hash a device could still reasonably ask this one for.
 *
 * Exported because it is the whole of the safety argument, and a test asserts it
 * directly rather than inferring it from what a sweep happened to delete.
 */
export async function reachableBlobHashes(
  db: OwlshelfDB,
  roomId: string,
  held: ReadonlySet<string> = new Set(),
): Promise<Set<string>> {
  const reachable = new Set<string>(held);

  const [profiles, locations, items, ops, snapshot] = await Promise.all([
    db.profiles.where("id").equals(roomId).toArray(),
    db.locations.where("profileId").equals(roomId).toArray(),
    db.items.where("profileId").equals(roomId).toArray(),
    db.ops.where("roomId").equals(roomId).toArray(),
    db.snapshots.get(roomId),
  ]);

  for (const hash of referencedBlobHashes([...profiles, ...locations, ...items, ...ops])) {
    reachable.add(hash);
  }
  // The snapshot's `mediaRefs` is derived from its rows at build time, so it is
  // the same set the covered ops would have named — and it is the ONLY record of
  // them once they are pruned.
  for (const hash of snapshot?.mediaRefs ?? []) {
    if (typeof hash === "string" && hash !== "") reachable.add(hash);
  }
  return reachable;
}

/**
 * Delete this room's unreachable blobs, at most once per `interval`.
 *
 * The floor row is written only AFTER a successful sweep, so a throw leaves the
 * gate open and the next verified catch-up retries instead of waiting a day for
 * nothing — the same rule `gc.ts` uses for its `cmd:` scans.
 */
export async function collectBlobs(
  db: OwlshelfDB,
  roomId: string,
  options: BlobGcOptions = {},
): Promise<BlobGcResult> {
  const now = options.now?.() ?? Date.now();
  const key = blobGcKey(roomId);
  const interval = options.interval ?? BLOB_GC_INTERVAL;

  if (options.force !== true) {
    const last = await db.meta.get(key);
    const at = typeof last?.at === "number" ? last.at : 0;
    if (now - at < interval) {
      return { ran: false, reason: "not-due", deleted: 0, bytes: 0, kept: 0 };
    }
  }

  const reachable = await reachableBlobHashes(db, roomId, options.held);
  const files = await db.files.where("roomId").equals(roomId).toArray();
  const dead = files.filter((file) => !reachable.has(file.hash));

  if (dead.length > 0) {
    // One transaction: a half-deleted set would be a state no reachability rule
    // describes, and the next sweep would have to guess whether it was a crash
    // or a decision.
    await db.transaction("rw", [db.files, db.meta], async () => {
      await db.files.bulkDelete(dead.map((file) => [file.roomId, file.hash]));
      await db.meta.put({ key, at: now });
    });
  } else {
    await db.meta.put({ key, at: now });
  }

  return {
    ran: true,
    deleted: dead.length,
    bytes: dead.reduce((total, file) => total + (file.bytes?.byteLength ?? 0), 0),
    kept: files.length - dead.length,
  };
}
