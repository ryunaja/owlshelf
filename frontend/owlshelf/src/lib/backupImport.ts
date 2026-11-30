/**
 * backupImport.ts — loading a backup as a NEW shelf (step 7a's `load` path).
 *
 * The rule this file implements was decided with the owner (2026-11-24), and it
 * is the difference between a backup that works and one that cannot:
 *
 *   **A restore RE-ROOTS.** Authority in this design is the owner's private
 *   key, pinned in the epoch-1 anchor. On a lost device that key is gone, no
 *   peer can reconstruct it, and the relay never held it — so a restored copy
 *   that kept the old trust root would be readable, syncable with peers who
 *   still hold the old key, and permanently unmanageable. The import therefore
 *   mints a fresh `roomId`, a fresh room key, and a fresh epoch-1 anchor signed
 *   by THIS device, then re-materialises the rows as baseline ops.
 *
 * It is a **fork**, and the UI says so: peers still on the old room neither see
 * the new one nor can be reached from it.
 *
 * ── Why `load` only ──────────────────────────────────────────────────────
 *
 * If a room with the archive's `roomId` already exists here, the caller wanted
 * the in-room RESTORE path (the high-water-mark reset that needs an
 * owner-or-recovery-device signature — roster v2, §5.10). That path is not
 * built, so this refuses rather than silently forking a shelf the user already
 * has. Refusing is the honest answer; forking over their data is not.
 *
 * ── One transaction, or nothing ──────────────────────────────────────────
 *
 * Every row, its baseline op, the outbox entry, the blobs and the room record
 * commit together. A half-imported room would be a shelf that renders and
 * cannot sync, which is worse than a failed import that says so. Everything
 * that needs `crypto.subtle` (hashing, signing) runs BEFORE the transaction,
 * because awaiting a non-IDB promise inside a Dexie transaction commits it
 * early.
 */

import type { OwlshelfDB } from "./db";
import { getDeviceKeys, bytesToB64url, type DeviceKeys } from "./keys";
import { sha256Hex } from "./hash";
import { mintHlc, type Hlc } from "./hlc";
import { mintEpoch } from "./roster";
import { mintRoomId } from "./rooms";
import { listRooms, readRoom, roomMetaKey } from "./roomMeta";
import { reduceOp } from "./reduce";
import { normalizePutPayload } from "./payload";
import { referencedBlobHashes } from "./exportBlobs";
import { ExportError, readExportArchive } from "./exportFormat";
import { BACKUP_TABLES, type BackupProvenance } from "./backupExport";
import type { FileRow, OutboxEntry, Room, RowOp, RowTable } from "./stores";

export interface ImportBackupInput {
  bytes: Uint8Array;
  password: string;
  /** Which room in the archive to load. Required when it carries more than one. */
  roomId?: string;
  /** Overrides the archived shelf name (the user renamed it on import). */
  name?: string;
  /** The room's relay. `null` is a local-only shelf, which is the honest
   *  default: a backup never carries an endpoint, so the importer cannot send
   *  credentials to one it did not choose (§8.3's trust prompt, by design). */
  relayUrl: string | null;
}

export interface ImportBackupDeps {
  db: OwlshelfDB;
  getDeviceId: () => Promise<string>;
  /** Injected by the harness; production uses the real clock and UUIDs. */
  now?: () => number;
  uuid?: () => string;
  random?: (bytes: number) => Uint8Array;
  /** Injected by the harness so signing does not race a key read. */
  keys?: DeviceKeys;
}

export interface ImportBackupResult {
  /** The NEW room's id — never the archive's. */
  roomId: string;
  name: string;
  rowCount: number;
  fileCount: number;
  /** Media the archive references but does not contain. Reported, not thrown:
   *  the shelf is usable and the user deserves to know which photos are gone. */
  missingMedia: string[];
  /** What the archive said about where it came from. Recorded, not trusted. */
  provenance: {
    sourceRoomId: string;
    sourceKeyGen: number;
    ownerPub: string | null;
    ownerDeviceId: string | null;
  };
}

const TABLE_SET = new Set<string>(BACKUP_TABLES);

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ExportError("shape", `${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

function isTombstone(row: Record<string, unknown>): boolean {
  return typeof row.deletedAt === "number";
}

/** The payload half of a stored row: identity and reducer columns are added by
 *  the reducer, never carried in an op. */
function payloadOf(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "id" || key === "profileId" || key === "winner" || key === "deletedAt") continue;
    out[key] = value;
  }
  return out;
}

/** `ExportFile` carries bytes, not a MIME type (the container is content
 *  addressed and deliberately says nothing about rendering). The store needs
 *  one, so the formats this app can produce are sniffed and everything else is
 *  opaque. */
function sniffContentType(bytes: Uint8Array): string {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  return "application/octet-stream";
}

interface ParsedRows {
  rows: Record<RowTable, Record<string, unknown>[]>;
  liveProfile: Record<string, unknown>;
}

/** Validate the archive's row section before anything is signed or written. */
function parseRows(room: { roomId: string; rows: Record<string, unknown[]> }): ParsedRows {
  for (const table of Object.keys(room.rows)) {
    if (!TABLE_SET.has(table)) {
      throw new ExportError(
        "shape",
        `the backup carries a table this version does not know: ${table}`,
      );
    }
  }

  const rows: Record<RowTable, Record<string, unknown>[]> = {
    profiles: [],
    locations: [],
    items: [],
  };
  for (const table of BACKUP_TABLES) {
    const listed = room.rows[table];
    if (!Array.isArray(listed)) {
      throw new ExportError("shape", `the backup has no ${table} rows`);
    }
    const seen = new Set<string>();
    for (const entry of listed) {
      const row = asRecord(entry, `${table} row`);
      if (typeof row.id !== "string" || row.id === "" || row.id.length > 200) {
        throw new ExportError("shape", `a ${table} row has no usable id`);
      }
      if (seen.has(row.id)) {
        throw new ExportError("shape", `${table} carries ${row.id} twice`);
      }
      seen.add(row.id);
      if (table !== "profiles" && row.profileId !== room.roomId) {
        throw new ExportError("shape", `${table} row ${row.id} belongs to another room`);
      }
      rows[table].push(row);
    }
  }

  if (rows.profiles.length !== 1 || rows.profiles[0].id !== room.roomId) {
    throw new ExportError("shape", "the backup does not carry exactly this shelf's profile");
  }
  if (isTombstone(rows.profiles[0])) {
    throw new ExportError("shape", "the shelf in this backup was deleted; there is nothing to load");
  }

  // Every item names a location. A live item whose location is not in the
  // archive is a hole a backup must not pass off as a shelf.
  const locationIds = new Set(rows.locations.map((row) => row.id));
  for (const item of rows.items) {
    if (typeof item.locationId !== "string" || !locationIds.has(item.locationId)) {
      throw new ExportError("shape", `item ${item.id} names a location the backup does not contain`);
    }
  }

  return { rows, liveProfile: rows.profiles[0] };
}

function readProvenance(meta: unknown, roomId: string): BackupProvenance | null {
  if (typeof meta !== "object" || meta === null) return null;
  const record = meta as Record<string, unknown>;
  if (record.backup !== 1 || record.app !== "owlshelf") return null;
  const shelves = record.shelves;
  if (typeof shelves !== "object" || shelves === null) return null;
  const entry = (shelves as Record<string, unknown>)[roomId];
  if (typeof entry !== "object" || entry === null) return null;
  const value = entry as Record<string, unknown>;
  return {
    name: typeof value.name === "string" && value.name !== "" ? value.name : "Shelf",
    type: value.type === "business" ? "business" : "personal",
    avatarEmoji: typeof value.avatarEmoji === "string" ? value.avatarEmoji : "",
    ownerPub: typeof value.ownerPub === "string" ? value.ownerPub : null,
    ownerDeviceId: typeof value.ownerDeviceId === "string" ? value.ownerDeviceId : null,
    keyGen: typeof value.keyGen === "number" ? value.keyGen : 0,
  };
}

/**
 * Decrypt a backup and write it as a NEW shelf. Throws (never half-writes) when
 * the archive is not one this build understands, or names a room already here.
 */
export async function importBackup(
  input: ImportBackupInput,
  deps: ImportBackupDeps,
): Promise<ImportBackupResult> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const random = deps.random ?? ((bytes: number) => crypto.getRandomValues(new Uint8Array(bytes)));
  const at = now();

  // 1. Decrypt and verify the container (hashes, AAD, kind). No app writes yet.
  const { archive, manifest } = await readExportArchive(input.bytes, input.password);

  const archiveRoom = (() => {
    const candidates = archive.rooms.filter((room) => room.roomId !== "");
    if (input.roomId !== undefined) {
      const chosen = candidates.find((room) => room.roomId === input.roomId);
      if (!chosen) throw new ExportError("shape", `the backup has no shelf ${input.roomId}`);
      return chosen;
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length === 0) throw new ExportError("shape", "the backup carries no shelf");
    throw new ExportError("shape", "the backup carries more than one shelf; choose one");
  })();

  // 2. This is the LOAD path only. A room already here needs an in-room
  //    restore, which needs a verifiable author (roster v2) and is not built.
  if (await readRoom(db, archiveRoom.roomId)) {
    throw new ExportError(
      "shape",
      "This shelf is already on this device. Restoring a shelf that is already here is not supported yet; importing would fork it, so nothing was written.",
    );
  }
  // A re-rooting import mints a NEW room id, so the check above cannot see a
  // second load of the SAME archive. Provenance is the durable answer.
  const alreadyLoaded = (await listRooms(db)).some(
    (room) =>
      room.importedFrom?.kind === "backup" &&
      room.importedFrom.sourceRoomId === archiveRoom.roomId,
  );
  if (alreadyLoaded) {
    throw new ExportError(
      "shape",
      "This backup has already been loaded on this device. Loading it again would make a second copy of the same shelf, so nothing was written.",
    );
  }

  const { rows, liveProfile } = parseRows(archiveRoom);
  const provenance = readProvenance(archive.meta, archiveRoom.roomId);

  // Row ids are preserved (items and locations name each other by id), so a
  // collision means these very rows are already here under another room. The
  // reducer would refuse them inside the transaction anyway; naming the cause
  // BEFORE anything is signed turns an internal invariant into a sentence.
  for (const table of ["locations", "items"] as const) {
    for (const row of rows[table]) {
      const existing = await db.table(table).get(row.id as string);
      if (existing) {
        throw new ExportError(
          "shape",
          "Shelf data from this backup is already on this device under another room. Loading it would overwrite that room, so nothing was written.",
        );
      }
    }
  }

  // 3. Blobs are verified against their content address BEFORE the transaction.
  const verified: Array<{ hash: string; bytes: Uint8Array<ArrayBuffer>; contentType: string }> = [];
  const seenHashes = new Set<string>();
  for (const file of archiveRoom.files) {
    if (seenHashes.has(file.hash)) {
      throw new ExportError("shape", `the backup carries ${file.hash} twice`);
    }
    seenHashes.add(file.hash);
    const bytes = file.bytes as Uint8Array<ArrayBuffer>;
    if ((await sha256Hex(bytes)) !== file.hash) {
      throw new ExportError("tampered", `blob ${file.hash} does not hash to its name`);
    }
    verified.push({ hash: file.hash, bytes, contentType: sniffContentType(file.bytes) });
  }

  // 4. Authority is re-minted HERE, by this device. Signing happens outside
  //    the transaction because `crypto.subtle` is not an IDB request.
  const deviceId = await deps.getDeviceId();
  const keys = deps.keys ?? (await getDeviceKeys(db));
  const roomId = mintRoomId(deviceId, random);
  const roomKey = bytesToB64url(random(32));
  const anchor = await mintEpoch(roomId, deviceId, keys.priv, 1, [
    { deviceId, role: "owner", addedAt: at },
  ]);

  const requestedName = input.name?.trim();
  if (requestedName !== undefined && requestedName.length === 0) {
    throw new ExportError("shape", "a shelf needs a name");
  }
  const name =
    requestedName ??
    (typeof liveProfile.name === "string" && liveProfile.name !== ""
      ? liveProfile.name
      : "Shelf");
  if (name.length > 100) throw new ExportError("shape", "that shelf name is too long");

  const writtenFiles: FileRow[] = verified.map((file) => ({
    roomId,
    hash: file.hash,
    bytes: file.bytes,
    size: file.bytes.length,
    contentType: file.contentType,
    createdAt: at,
  }));

  // 5. Rows → baseline ops, all in one transaction.
  let rowCount = 0;
  let missingMedia: string[] = [];

  await db.transaction(
    "rw",
    [db.meta, db.profiles, db.locations, db.items, db.ops, db.outbox, db.files],
    async () => {
      const clock: Hlc = { ts: 0, counter: 0 };
      let nextAuthorSeq = 1;
      const outbox: OutboxEntry[] = [];

      const emit = async (
        table: RowTable,
        rowId: string,
        row: Record<string, unknown>,
      ): Promise<void> => {
        const tombstone = isTombstone(row);
        let payload: Record<string, unknown> | undefined;
        if (!tombstone) {
          const normalized = normalizePutPayload(table, payloadOf(row), { side: "mint" });
          if (!normalized.ok) {
            throw new ExportError("shape", `${table} row ${rowId} is not a valid ${table} row`);
          }
          payload = normalized.value;
        }
        const stamp = mintHlc(clock, at);
        clock.ts = stamp.ts;
        clock.counter = stamp.counter;
        const op: RowOp = {
          opId: uuid(),
          roomId,
          deviceId,
          authorSeq: nextAuthorSeq,
          hlcTs: stamp.ts,
          hlcCounter: stamp.counter,
          type: tombstone ? "delete" : "put",
          table,
          rowId,
          ...(payload === undefined ? {} : { payload }),
        };
        nextAuthorSeq += 1;
        await reduceOp(db, op);
        outbox.push({
          opId: op.opId,
          roomId,
          deviceId,
          authorSeq: op.authorSeq,
          state: "pending",
          attempts: 0,
          createdAt: at,
        });
        rowCount += 1;
      };

      await emit("profiles", roomId, {
        name,
        type: liveProfile.type === "business" ? "business" : "personal",
        avatarEmoji: typeof liveProfile.avatarEmoji === "string" ? liveProfile.avatarEmoji : "",
      });
      for (const location of rows.locations) {
        await emit("locations", location.id as string, location);
      }
      for (const item of rows.items) {
        await emit("items", item.id as string, item);
      }

      await db.outbox.bulkPut(outbox);
      if (writtenFiles.length > 0) await db.files.bulkPut(writtenFiles);

      const room: Room = {
        roomId,
        profileId: roomId,
        relayUrl: input.relayUrl,
        keyGen: 1,
        roomKey,
        roster: anchor.members,
        cursorIn: {},
        nextAuthorSeq,
        clock: { ts: clock.ts, counter: clock.counter },
        createdAt: at,
        createdBy: deviceId,
        ownerPub: keys.pub,
        rosterAnchor: anchor,
        rosterEpoch: 1,
        rosterChain: [anchor],
        importedFrom: {
          kind: "backup",
          sourceRoomId: archiveRoom.roomId,
          sourceKeyGen: provenance?.keyGen ?? archiveRoom.keyGen,
          archiveCreatedAt: manifest.createdAt,
          importedAt: at,
          ownerPub: provenance?.ownerPub ?? null,
          ownerDeviceId: provenance?.ownerDeviceId ?? null,
        },
      };
      await db.meta.put({ key: roomMetaKey(roomId), ...room });

      // What the archive references but does not contain. Reported, never
      // thrown: the text is honest and the shelf still works.
      const referenced = referencedBlobHashes([
        { name, avatarEmoji: liveProfile.avatarEmoji },
        ...rows.locations,
        ...rows.items,
      ]);
      missingMedia = [...referenced].filter((hash) => !seenHashes.has(hash)).sort();
    },
  );

  return {
    roomId,
    name,
    rowCount,
    fileCount: writtenFiles.length,
    missingMedia,
    provenance: {
      sourceRoomId: archiveRoom.roomId,
      sourceKeyGen: provenance?.keyGen ?? archiveRoom.keyGen,
      ownerPub: provenance?.ownerPub ?? null,
      ownerDeviceId: provenance?.ownerDeviceId ?? null,
    },
  };
}
