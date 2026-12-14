/**
 * backupExport.ts — what goes INTO a backup, and what to say when something is
 * missing (plan §8.3, §15.9, gate F; step 7a).
 *
 * The container is `exportFormat.ts` (sealed sections, AAD per path, PBKDF2).
 * This module is the half that knows what a SHELF is:
 *
 *   one room  →  rows (profiles/locations/items, tombstones included)
 *                + the blobs those rows reference
 *                + provenance (who owned the room this came from)
 *
 * ── What a backup is not ─────────────────────────────────────────────────
 *
 * No op log, no `roomKey`, no `deviceId`, no `deviceKeys` — the rule from
 * code-vs-plan §5.7, restated because it is the difference between a backup and
 * a clone:
 *
 *  - **No op log.** A backup restores by RE-BASELINING: the importer mints a
 *    fresh room and its own epoch-1 history, so shipping the old log would
 *    invite an importer to replay history that belongs to a different room.
 *    The container still requires `ops.jsonl.bin`, so the section is present
 *    and empty, and the manifest's `logMode` is `"full"` by definition.
 *  - **No room key.** It would be the credential to a room the restored copy is
 *    not on (and the re-root mints its own).
 *  - **No device identity.** Shipping the id or keypair would mint a second
 *    physical device that claims one roster slot. Provenance (`ownerPub`,
 *    `ownerDeviceId`) is allowed precisely because it is a CLAIM the importer
 *    records and does not believe.
 *
 * ── One read transaction ─────────────────────────────────────────────────
 *
 * Rows, the room record and the blob store are read inside ONE read
 * transaction (§8.3's "consistent snapshot"), so a mutation racing the export
 * cannot produce a manifest over half-updated data. The signing/hashing still
 * happen outside, because `crypto.subtle` is not an IndexedDB request.
 */

import type { OwlshelfDB } from "./db";
import { collectExportBlobs } from "./exportBlobs";
import {
  assertNoDeviceIdentity,
  writeExportArchive,
  ExportError,
  type ExportFile,
  type ExportManifest,
} from "./exportFormat";
import { roomMetaKey } from "./roomMeta";
import type { Room, RowTable } from "./stores";

/** Every table a backup carries. Anything else in an archive is refused by the
 *  importer rather than silently ignored. */
export const BACKUP_TABLES: readonly RowTable[] = ["profiles", "locations", "items"];

/**
 * Per-shelf provenance, stored in the archive's `meta` section.
 *
 * Deliberately room-SCOPED but not room-IDENTIFYING for the importer: after a
 * load the rows live in a NEW room, and this block is what lets the UI say
 * "this came from Dana's shelf" while every byte of authority is re-minted
 * locally.
 */
export interface BackupProvenance {
  name: string;
  type: "personal" | "business";
  avatarEmoji: string;
  /** The owner's public key. Not a credential: it cannot sign. */
  ownerPub: string | null;
  /** The owner's DEVICE id. Provenance only — it is not this device, and the
   *  restored room never writes an op under it. */
  ownerDeviceId: string | null;
  keyGen: number;
}

export interface BackupMeta {
  backup: 1;
  app: "owlshelf";
  exportedAt: number;
  /** roomId → provenance. Keyed by the OLD room id, which is not claimed. */
  shelves: Record<string, BackupProvenance>;
}

export interface RoomBackupOptions {
  /** Tests only: the shipped archive uses §15.9's 600 000. */
  iterations?: number;
  /** Injected so a test can make two archives comparable. */
  now?: number;
}

export interface RoomBackup {
  bytes: Uint8Array;
  filename: string;
  manifest: ExportManifest;
  /** Container warnings (size) plus the not-backed-up sentence. */
  warnings: string[];
  /** Referenced hashes that are not in this store, so they are NOT in the
   *  archive. Named per hash so a support thread can find them. */
  missing: string[];
  /** Stored blobs no exported row references. Excluded (that is compaction),
   *  and counted so a reference-scanning bug shows up as a jump. */
  orphanCount: number;
  rowCount: number;
  fileCount: number;
}

function isTombstone(row: Record<string, unknown>): boolean {
  return typeof row.deletedAt === "number";
}

/** `The Hobbit` → `the-hobbit`; empty or non-ASCII-only names get a fallback. */
function slug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned === "" ? "shelf" : cleaned;
}

export function backupFilename(name: string, at: number): string {
  const date = new Date(at).toISOString().slice(0, 10);
  return `owlshelf-backup-${slug(name)}-${date}.owlshelf.zip`;
}

/** Rows travel exactly as stored — `winner` and `deletedAt` included — because
 *  the importer needs `deletedAt` to distinguish "deleted" from "never here".
 *  The check is an identity check, not a re-validation: a row that names
 *  another room in its own table is not a row this archive may carry. */
function asRows(value: unknown[], table: RowTable, roomId: string): Record<string, unknown>[] {
  return value.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ExportError("shape", `${table} contains a row that is not an object`);
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id === "") {
      throw new ExportError("shape", `${table} contains a row with no id`);
    }
    if (table !== "profiles" && row.profileId !== roomId) {
      throw new ExportError("shape", `${table} row ${row.id} belongs to another room`);
    }
    if (table === "profiles" && row.id !== roomId) {
      throw new ExportError("shape", `profile row ${row.id} is not this room's profile`);
    }
    return row;
  });
}

interface Snapshot {
  room: Room;
  profile: Record<string, unknown>;
  rows: Record<RowTable, Record<string, unknown>[]>;
  files: Array<{ hash: string; bytes: Uint8Array<ArrayBuffer> }>;
}

/**
 * Build the encrypted archive for ONE room.
 *
 * Refuses an empty or missing room, and refuses a profile row that is itself
 * tombstoned: that shelf was deleted, and a "backup" of a deleted shelf would
 * import as an invisible room.
 */
export async function exportRoomBackup(
  db: OwlshelfDB,
  roomId: string,
  password: string,
  options: RoomBackupOptions = {},
): Promise<RoomBackup> {
  if (password.length === 0) throw new ExportError("shape", "a backup needs a password");
  const at = options.now ?? Date.now();

  const snapshot = await db.transaction(
    "r",
    [db.meta, db.profiles, db.locations, db.items, db.files],
    async (): Promise<Snapshot> => {
      const roomRow = await db.meta.get(roomMetaKey(roomId));
      const room = roomRow as unknown as Room | undefined;
      if (!room) throw new ExportError("shape", `no room ${roomId} on this device`);

      const profileRow = await db.profiles.get(roomId);
      if (!profileRow) throw new ExportError("shape", `room ${roomId} has no profile row`);
      const profile = profileRow as unknown as Record<string, unknown>;
      if (isTombstone(profile)) {
        throw new ExportError("shape", `the shelf ${roomId} was deleted; there is nothing to back up`);
      }

      const [locations, items, files] = await Promise.all([
        db.locations.where("profileId").equals(roomId).toArray(),
        db.items.where("profileId").equals(roomId).toArray(),
        db.files.filter((file) => file.roomId === roomId).toArray(),
      ]);

      return {
        room,
        profile,
        rows: {
          profiles: [profile],
          locations: locations as unknown as Record<string, unknown>[],
          items: items as unknown as Record<string, unknown>[],
        },
        files: files.map((file) => ({
          hash: file.hash,
          // A copy with its own buffer: the archive must not alias a row a
          // running write could still mutate.
          bytes: new Uint8Array(file.bytes) as Uint8Array<ArrayBuffer>,
        })),
      };
    },
  );

  const rows = {
    profiles: asRows(snapshot.rows.profiles, "profiles", roomId),
    locations: asRows(snapshot.rows.locations, "locations", roomId),
    items: asRows(snapshot.rows.items, "items", roomId),
  };
  const rowCount = rows.profiles.length + rows.locations.length + rows.items.length;

  // Every row the archive carries is scanned, tombstones included. A tombstone
  // still names its media on this schema (the reducer keeps the previous
  // content), and a conflict resolve can bring that row back — so dropping the
  // blob would ship a backup with a dangling reference in it.
  const selection = collectExportBlobs(
    [...rows.profiles, ...rows.locations, ...rows.items],
    snapshot.files,
  );

  const owner = snapshot.room.roster.find((member) => member.role === "owner");
  const provenance: BackupProvenance = {
    name: typeof snapshot.profile.name === "string" ? snapshot.profile.name : "Shelf",
    type: snapshot.profile.type === "business" ? "business" : "personal",
    avatarEmoji: typeof snapshot.profile.avatarEmoji === "string" ? snapshot.profile.avatarEmoji : "",
    ownerPub: snapshot.room.ownerPub ?? null,
    // `rosterAnchor` is immutable and signed, so the owner named there is the
    // one who minted the room — not whoever happens to be in `roster` now.
    ownerDeviceId:
      snapshot.room.rosterAnchor?.members.find((member) => member.role === "owner")?.deviceId ??
      owner?.deviceId ??
      null,
    keyGen: snapshot.room.keyGen,
  };

  const meta: BackupMeta = {
    backup: 1,
    app: "owlshelf",
    exportedAt: at,
    shelves: { [roomId]: provenance },
  };
  // Belt and braces: the writer refuses device identity at the top level. The
  // nested `shelves` block is built above and carries provenance only, and the
  // suite asserts the decrypted archive contains no key or device credential.
  assertNoDeviceIdentity(meta as unknown as Record<string, unknown>, "write");

  const files: ExportFile[] = selection.included;
  const written = await writeExportArchive(
    {
      meta: meta as unknown as Record<string, unknown>,
      rooms: [
        {
          roomId,
          keyGen: snapshot.room.keyGen,
          rows: rows as unknown as Record<string, unknown[]>,
          // A backup is rows + blobs. The container has a section for an op
          // log; a backup's is empty by definition (the restore re-baselines).
          opsJsonl: "",
          files,
        },
      ],
    },
    password,
    { now: at, ...(options.iterations === undefined ? {} : { iterations: options.iterations }) },
  );

  const warnings = [...written.warnings];
  if (selection.missing.length > 0) {
    const noun = selection.missing.length === 1 ? "file is" : "files are";
    warnings.push(
      `${selection.missing.length} ${noun} missing from this device, so ${
        selection.missing.length === 1 ? "it is" : "they are"
      } not in this backup: ${selection.missing.join(", ")}`,
    );
  }

  return {
    bytes: written.bytes,
    filename: backupFilename(provenance.name, at),
    manifest: written.manifest,
    warnings,
    missing: selection.missing,
    orphanCount: selection.orphanCount,
    rowCount,
    fileCount: files.length,
  };
}
