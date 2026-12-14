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
import { mayAuthorizeReset, mintEpoch } from "./roster";
import { mintReset, verifyControlOp, applyVerifiedControlOp, type ControlOp } from "./control";
import { mintRoomId } from "./rooms";
import { listRooms, readRoom, roomMetaKey } from "./roomMeta";
import { reduceOp } from "./reduce";
import { normalizePutPayload } from "./payload";
import { referencedBlobHashes } from "./exportBlobs";
import { ExportError, readExportArchive, type ExportRoom, type ReadExportResult } from "./exportFormat";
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

export interface RestoreBackupInput {
  /** The archive. */
  bytes: Uint8Array;
  password: string;
  /** The shelf to restore INTO. Must be a room this device already holds. */
  roomId: string;
}

export interface RestoreBackupResult {
  ok: true;
  roomId: string;
  /** The backup's own date: what the shelf now says happened "as of". */
  baselineAt: number;
  /** How many rows the archive re-materialised (profile included). */
  written: number;
  /** Live rows the archive does not contain, tombstoned so they disappear. */
  removed: number;
  fileCount: number;
  /** Media the archive references but does not contain. Reported, not thrown. */
  missingMedia: string[];
  /** The signed authorisation, for the worker to broadcast. */
  op: ControlOp;
}

export interface RestoreBackupDeps {
  db: OwlshelfDB;
  getDeviceId: () => Promise<string>;
  now?: () => number;
  uuid?: () => string;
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
 * Everything both import modes need from an archive, verified.
 *
 * `load` (no room with that id: re-root as a new shelf) and `restore` (the room
 * is here: replace its baseline) differ only in what they do with this — the
 * container, the row shape, the provenance and every blob hash are the same
 * checks, and two copies of them would eventually disagree about which one is
 * "the" archive.
 */
interface OpenedArchive {
  manifest: ReadExportResult["manifest"];
  archiveRoom: ExportRoom;
  provenance: BackupProvenance | null;
  rows: ParsedRows["rows"];
  liveProfile: Record<string, unknown>;
  verified: Array<{ hash: string; bytes: Uint8Array<ArrayBuffer>; contentType: string }>;
  seenHashes: Set<string>;
}

async function openArchive(
  bytes: Uint8Array,
  password: string,
  roomId: string | undefined,
): Promise<OpenedArchive> {
  const { archive, manifest } = await readExportArchive(bytes, password);

  const archiveRoom = (() => {
    const candidates = archive.rooms.filter((room) => room.roomId !== "");
    if (roomId !== undefined) {
      const chosen = candidates.find((room) => room.roomId === roomId);
      if (!chosen) throw new ExportError("shape", `the backup has no shelf ${roomId}`);
      return chosen;
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length === 0) throw new ExportError("shape", "the backup carries no shelf");
    throw new ExportError("shape", "the backup carries more than one shelf; choose one");
  })();

  const { rows, liveProfile } = parseRows(archiveRoom);
  const provenance = readProvenance(archive.meta, archiveRoom.roomId);

  // Blobs are verified against their content address BEFORE any transaction: a
  // half-verified archive is how "imported the rows, lost the photos" happens.
  const verified: OpenedArchive["verified"] = [];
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

  return { manifest, archiveRoom, provenance, rows, liveProfile, verified, seenHashes };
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
  const { manifest, archiveRoom, provenance, rows, liveProfile, verified, seenHashes } =
    await openArchive(input.bytes, input.password, input.roomId);

  // 2. This is the LOAD path only. A room already here is the RESTORE path:
  //    `restoreBackup` below replaces its baseline instead of forking it.
  if (await readRoom(db, archiveRoom.roomId)) {
    throw new ExportError(
      "shape",
      "This shelf is already on this device. Open it and use Restore into this shelf (in its Share dialog) instead of loading it: loading would fork the shelf and leave two rooms with the same history.",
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

  // 3. Authority is re-minted HERE, by this device. Signing happens outside
  //    the transaction because `crypto.subtle` is not an IDB request.
  const deviceId = await deps.getDeviceId();
  const keys = deps.keys ?? (await getDeviceKeys(db));
  const roomId = mintRoomId(deviceId, random);
  const roomKey = bytesToB64url(random(32));
  const anchor = await mintEpoch(roomId, { deviceId, pub: keys.pub, priv: keys.priv }, 1, [
    { deviceId, pub: keys.pub, role: "owner", addedAt: at },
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

// ─── Restore: replace a shelf's baseline with a backup's rows ──────────────

/**
 * Restore a backup INTO the shelf this device already holds (7a's `restore`).
 *
 * The rule this file cannot bend (§5.7, owner decision 2026-11-24): **a rewind is
 * not expressible in this synchronisation model, and it must not be faked.**
 * Rows are LWW registers, cursors only move forward, and there is no inverse op,
 * so "clear it and catch up" arrives exactly where it started. What DOES work is
 * re-materialising the backup forward:
 *
 *  - every archived row becomes a `put` with a FRESH HLC,
 *  - every live row the archive does not contain becomes an explicit tombstone,
 *  - and ordinary convergence does the rest, because everything older loses on
 *    HLC.
 *
 * The result is a **high-water mark, not a time machine**: an edit authored
 * before the reset loses even if it arrived later, while an edit from a device
 * that has not yet seen the reset survives on its own HLC for as long as it is
 * newer. Clock skew widens that window. The UI must therefore say "restored to
 * the backup from <date>; changes made after that date were discarded" and not
 * imply surgery — `baselineAt` is exactly that date, and it comes back in the
 * result so no caller has to guess it.
 *
 * Authority is a signed `reset` control op (`mintReset`), not a local decision:
 * a device that discards other people's work has to be able to prove it was
 * allowed to. `mayAuthorizeReset` is the rule — owner, or a member the owner
 * nominated as `recovery` — and `verifyControlOp` runs the same check the peers
 * will run, BEFORE the transaction that rewrites every row, so a refusal cannot
 * leave a shelf that claims a new baseline and does not have one.
 *
 * One transaction, or nothing: rows, baseline ops, outbox entries, blobs and the
 * room's `reset` record commit together. Signing and verification happen outside
 * it, because `crypto.subtle` is not an IDB request and awaiting one inside a
 * Dexie transaction commits it early.
 */
export async function restoreBackup(
  input: RestoreBackupInput,
  deps: RestoreBackupDeps,
): Promise<RestoreBackupResult> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const at = now();

  const opened = await openArchive(input.bytes, input.password, input.roomId);
  const { manifest, archiveRoom, rows, liveProfile, verified, seenHashes } = opened;

  const room = await readRoom(db, input.roomId);
  if (!room) {
    throw new ExportError(
      "shape",
      "That shelf is not on this device. Load the backup as a new shelf instead.",
    );
  }
  // The archive must be of THIS room. Restoring shelf A's rows into shelf B
  // would move rows between rooms, which the reducer refuses anyway (profiles
  // are room-keyed) and which nobody could mean.
  if (archiveRoom.roomId !== room.roomId) {
    throw new ExportError(
      "shape",
      "That backup belongs to a different shelf. Restoring it here would move rows between shelves, so nothing was written.",
    );
  }

  const deviceId = await deps.getDeviceId();
  const keys = deps.keys ?? (await getDeviceKeys(db));
  if (!mayAuthorizeReset(room, deviceId)) {
    throw new ExportError(
      "authority",
      "Only this shelf's owner, or a device it nominated as a recovery device, can restore it. Nothing was written.",
    );
  }

  // The exact rows the reset authorises: the container's own digest for this
  // section, so a peer can check that the baseline it is about to adopt is the
  // one the signer meant.
  const digest = manifest.rooms.find((entry) => entry.roomId === archiveRoom.roomId)?.rows.digest;
  if (typeof digest !== "string") {
    throw new ExportError("shape", "the manifest does not describe this shelf's rows");
  }

  let op: ControlOp;
  try {
    op = await mintReset(room, keys, deviceId, {
      sourceRoomId: archiveRoom.roomId,
      baselineAt: manifest.createdAt,
      digest,
    });
  } catch (cause) {
    throw new ExportError(
      "authority",
      cause instanceof Error ? cause.message : "this device cannot authorise a restore",
    );
  }

  // Verification — the peers' own check, run here first.
  const denial = await verifyControlOp(db, room.roomId, op);
  if (denial !== null) {
    throw new ExportError("authority", `the restore was refused before it started: ${denial}`);
  }

  const writtenFiles: FileRow[] = verified.map((file) => ({
    roomId: room.roomId,
    hash: file.hash,
    bytes: file.bytes,
    size: file.bytes.length,
    contentType: file.contentType,
    createdAt: at,
  }));

  let written = 0;
  let removed = 0;
  let missingMedia: string[] = [];

  await db.transaction(
    "rw",
    [db.meta, db.profiles, db.locations, db.items, db.ops, db.outbox, db.files],
    async () => {
      const live = (await readRoom(db, room.roomId)) ?? room;
      // The reset record is part of this transaction, not a separate write: a
      // baseline that half-landed is the one outcome worse than a refusal.
      const refusal = await applyVerifiedControlOp(db, live, op);
      if (refusal !== null) {
        throw new ExportError("shape", `the restore was refused: ${refusal}`);
      }

      const clock: Hlc = { ...live.clock };
      let nextAuthorSeq = live.nextAuthorSeq;
      const outbox: OutboxEntry[] = [];
      const archived = new Set<string>();

      const emit = async (
        table: RowTable,
        rowId: string,
        row: Record<string, unknown> | null,
      ): Promise<void> => {
        const tombstone = row === null || isTombstone(row);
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
        const emitted: RowOp = {
          opId: uuid(),
          roomId: live.roomId,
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
        await reduceOp(db, emitted);
        outbox.push({
          opId: emitted.opId,
          roomId: emitted.roomId,
          deviceId,
          authorSeq: emitted.authorSeq,
          state: "pending",
          attempts: 0,
          createdAt: at,
        });
        written += 1;
      };

      // 1. Every archived row, forward. The profile row is the room's own; its
      //    id is the roomId by contract (`parseRows` enforced it).
      await emit("profiles", live.roomId, {
        ...liveProfile,
        name:
          typeof liveProfile.name === "string" && liveProfile.name !== ""
            ? liveProfile.name
            : "Shelf",
      });
      archived.add(live.roomId);
      for (const location of rows.locations) {
        archived.add(location.id as string);
        await emit("locations", location.id as string, location);
      }
      for (const item of rows.items) {
        archived.add(item.id as string);
        await emit("items", item.id as string, item);
      }

      // 2. Everything the archive does NOT contain, tombstoned. A restore that
      //    only overwrote what the backup happens to have would leave every
      //    later addition sitting there, which is not the point the user chose.
      for (const table of ["locations", "items"] as const) {
        const localRows = (await db.table(table).where("profileId").equals(live.roomId).toArray()) as Array<
          Record<string, unknown>
        >;
        for (const row of localRows) {
          const rowId = row.id as string;
          if (archived.has(rowId)) continue;
          if (typeof row.deletedAt === "number") continue; // already gone
          await emit(table, rowId, null);
          removed += 1;
        }
      }

      await db.outbox.bulkPut(outbox);
      if (writtenFiles.length > 0) await db.files.bulkPut(writtenFiles);

      // The reset record was written by `applyVerifiedControlOp` onto `live`;
      // the clock and sequence moved with the baseline, so they are persisted
      // here in the same transaction.
      live.nextAuthorSeq = nextAuthorSeq;
      live.clock = { ts: clock.ts, counter: clock.counter };
      await db.meta.put({ key: roomMetaKey(live.roomId), ...live });

      const referenced = referencedBlobHashes([
        { name: String(liveProfile.name ?? ""), avatarEmoji: liveProfile.avatarEmoji },
        ...rows.locations,
        ...rows.items,
      ]);
      missingMedia = [...referenced].filter((hash) => !seenHashes.has(hash)).sort();
    },
  );

  return {
    ok: true,
    roomId: room.roomId,
    baselineAt: manifest.createdAt,
    written,
    removed,
    fileCount: writtenFiles.length,
    missingMedia,
    op,
  };
}
