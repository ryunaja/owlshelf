/**
 * exportBlobs.ts — which blobs go into a backup, and what to say when one is gone.
 *
 * This is the blob-compaction step of the export path (§8.3, §15.9, gate F). A
 * room's `files` store accumulates every blob ever stored: photos of deleted
 * items, blobs orphaned by a tombstone, media from a member who left. Copying
 * `files` wholesale would inflate a backup with bytes no row points at, so the
 * archive carries exactly the blobs the *live rows* reference, each once.
 *
 * Two things it refuses to do silently:
 *
 * - **A referenced blob that is not in the store is reported, not skipped.** Plan
 *   §8.3 and gate F both say a sole copy must say "not backed up" rather than
 *   hand back a backup with a hole in it. The caller turns `missing` into that
 *   sentence; an exporter that dropped it would report success over a photo the
 *   user can never get back.
 * - **An unreferenced blob is excluded but counted.** Excluding it is the point
 *   (that is the compaction); counting it is what lets 7b's GC see the same
 *   number and lets a bug in reference-scanning show up as a jump rather than as
 *   quietly missing media.
 *
 * The reference format is the one the app already uses: `idb://<hash>` inside a
 * row field (`capture.ts` stores it, `mediaUrl.ts` resolves it, `blobDemand.ts`
 * asks for it over the wire).
 */

import type { ExportFile } from "./exportFormat";

export const IDB_PREFIX = "idb://";

function hashOf(value: string): string | null {
  if (!value.startsWith(IDB_PREFIX)) return null;
  const hash = value.slice(IDB_PREFIX.length);
  return hash === "" ? null : hash;
}

/**
 * Every `idb://` hash reachable from these rows, at any depth.
 *
 * Rows are untrusted input as far as this module is concerned: a peer authored
 * them, so the walk is bounded by the data it was given and never assumes a
 * shape. Only strings are inspected; nothing is executed and nothing is coerced.
 */
export function referencedBlobHashes(rows: readonly unknown[]): Set<string> {
  const found = new Set<string>();
  const seen = new Set<object>();

  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const hash = hashOf(value);
      if (hash !== null) found.add(hash);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    if (typeof value === "object" && value !== null) {
      // A cyclic row cannot come out of JSON, but a caller can hand this module
      // anything; the guard costs one Set and keeps the walk total.
      if (seen.has(value)) return;
      seen.add(value);
      for (const entry of Object.values(value as Record<string, unknown>)) walk(entry);
    }
  };

  for (const row of rows) walk(row);
  return found;
}

export interface BlobSource {
  hash: string;
  bytes: Uint8Array;
}

export interface BlobSelection {
  /** The archive's blob list: referenced only, one per hash, sorted by hash. */
  included: ExportFile[];
  /** Referenced by a row but ABSENT from the store — the "not backed up" list. */
  missing: string[];
  /** Stored but referenced by nothing: excluded, and reported so it is visible. */
  orphanCount: number;
  /** Total plaintext bytes of `included`. */
  bytes: number;
}

/**
 * Select the blobs a backup needs.
 *
 * `rows` must be the rows the archive will actually contain (live and tombstoned;
 * a tombstone's blob is unreferenced by definition once the row no longer names
 * it). `files` is the room's whole `files` store; the selection never mutates it.
 */
export function collectExportBlobs(
  rows: readonly unknown[],
  files: readonly BlobSource[],
): BlobSelection {
  const referenced = referencedBlobHashes(rows);
  const byHash = new Map<string, BlobSource>();
  for (const file of files) {
    // First wins: the store is hash-addressed, so a duplicate means a bug or a
    // re-fetch that raced. Keeping one is what makes this compaction.
    if (!byHash.has(file.hash)) byHash.set(file.hash, file);
  }

  const included: ExportFile[] = [];
  const missing: string[] = [];
  let bytes = 0;

  for (const hash of [...referenced].sort((a, b) => a.localeCompare(b))) {
    const file = byHash.get(hash);
    if (!file) {
      missing.push(hash);
      continue;
    }
    included.push({ hash, bytes: file.bytes });
    bytes += file.bytes.length;
  }

  let orphanCount = 0;
  for (const hash of byHash.keys()) {
    if (!referenced.has(hash)) orphanCount += 1;
  }

  return { included, missing, orphanCount, bytes };
}
