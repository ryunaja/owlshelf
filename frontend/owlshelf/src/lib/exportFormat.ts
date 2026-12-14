/**
 * exportFormat.ts — the export CONTAINER (§15.9, gate F).
 *
 * One ZIP, extension `.owlshelf.zip`, encrypted with a password the user chose:
 *
 *   header.json                        PLAINTEXT — the only readable part
 *   manifest.bin                       AEAD, AAD "manifest"
 *   meta.json.bin                      AEAD, AAD "meta"
 *   rooms/<roomId>/rows.json.bin       AEAD, AAD "room:<id>:rows"
 *   rooms/<roomId>/ops.jsonl.bin       AEAD, AAD "room:<id>:ops"
 *   rooms/<roomId>/files/<hash>.enc    AEAD, AAD "room:<id>:file:<hash>"
 *
 * Why this shape, and not one big encrypted blob:
 *
 * - **Streaming and section digests.** §15.9 wants per-section digests and blobs
 *   binary; a single blob cannot be verified per section without decrypting all
 *   of it.
 * - **The AAD binds each ciphertext to its path.** Without it, an attacker who
 *   can rewrite the ZIP can swap two files and every GCM tag still verifies —
 *   the archive would decrypt "cleanly" into the wrong rooms. The AAD is the
 *   only thing that makes the path part of the ciphertext, so a swap fails the
 *   tag instead of silently restoring the wrong data.
 * - **`header.json` is plaintext on purpose.** It carries the salt and the KDF
 *   parameters, which are needed BEFORE any key exists. It is also the only
 *   place a reader can learn that the archive needs a password at all. It
 *   contains no secret: a salt and an iteration count.
 *
 * What this module does NOT do (the next slice): deciding WHAT to export, and
 * applying an import to a database. That needs staging and resumability
 * (§13/gate F), and it is where `keyGen` downgrade and duplicate detection
 * live. Keeping the container pure is what lets those be tested separately.
 */

import { deflateSync, inflateSync, unzipSync, zipSync } from "fflate";

/** §8.3: `"full"` only before compaction; afterwards it is snapshot + tail. */
export type LogMode = "full" | "snapshot+tail";

export interface ExportFile {
  /** sha256 of the bytes, lowercase hex — the blob address the rows reference. */
  hash: string;
  bytes: Uint8Array;
}

export interface ExportRoom {
  roomId: string;
  /** The generation the rows/ops were read at. An import may never lower it. */
  keyGen: number;
  /** table name → rows, exactly as stored (tombstones included). */
  rows: Record<string, unknown[]>;
  /** One op per line, no trailing newline required. */
  opsJsonl: string;
  files: ExportFile[];
}

export interface ExportArchive {
  /** Everything that is NOT room-scoped: backup provenance, prefs. */
  meta: Record<string, unknown>;
  rooms: ExportRoom[];
}

export interface ExportCryptoHeader {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  cipher: "AES-256-GCM";
  /** base64 of the 16-byte salt. Not a secret; see the file header. */
  salt: string;
}

export interface ExportManifestRoom {
  roomId: string;
  keyGen: number;
  rows: ExportSection;
  ops: ExportSection;
  files: Array<{ hash: string } & ExportSection>;
}

/** What an archive IS. Declared, never inferred: a `backup` re-roots on restore
 *  and a future `room-snapshot` does not, and a reader that had to guess would
 *  eventually guess a snapshot into a new shelf and call it a restore. */
export type ExportKind = "backup";

/**
 * One sealed section, described.
 *
 * `bytes` is the PLAINTEXT length and `digest` is over the plaintext, so both
 * describe the data and not the container: compression can change between
 * versions without invalidating what a digest means. `codec` says how to
 * unpack, because a reader must not guess.
 */
export interface ExportSection {
  digest: string;
  bytes: number;
  codec: "deflate" | "raw";
}

/** Written encrypted as `manifest.bin`: the index and the integrity claims. */
export interface ExportManifest {
  v: 1;
  kind: ExportKind;
  createdAt: number;
  logMode: LogMode;
  meta: ExportSection;
  rooms: ExportManifestRoom[];
}

export type ExportErrorCode =
  | "identity"
  | "bad-password"
  | "tampered"
  | "truncated"
  | "version"
  | "missing-entry"
  | "unexpected-entry"
  | "shape"
  /** The archive is sound, but this device may not do what was asked with it —
   *  a restore, where only the owner or a nominated recovery device may sign the
   *  reset. Separate from `shape` on purpose: the file is fine, the caller is
   *  not, and telling the user their backup is broken would send them looking
   *  for the wrong problem. */
  | "authority";

export class ExportError extends Error {
  readonly code: ExportErrorCode;

  constructor(code: ExportErrorCode, message: string) {
    super(message);
    this.name = "ExportError";
    this.code = code;
  }
}

/**
 * Meta rows that are DEVICE identity, not data: the id this browser answers to
 * and the Ed25519 keypair that signs for it.
 *
 * An export exists to back the DATA up and restore it on another device with no
 * relay in the path — it is a copy of a shelf, not a copy of a device.
 *
 * The exclusion is about CONTROL and IDENTITY, never about secrecy: an attacker
 * who has the device already holds  and reads every row (succession §0
 * states this table), so an archive cannot leak anything that was still secret.
 * What shipping these two rows would do is mint a second device with the same id
 * and the same signing key — two holders of one key, two devices claiming one
 * roster slot, and no way to tell which one signed. That is a split-brain and
 * support problem, and it makes "reinstall from backup" indistinguishable from
 * "the original device came back". They are therefore refused at BOTH ends — a
 * writer that is handed them is a caller bug, and a reader that finds them is
 * looking at an archive built by something other than this app.
 *
 * What the archive DOES carry is the room's trust root: , ,
 * /, . Without those a restore could not
 * verify its own history or be re-paired (gate F: "a post-compaction joiner
 * verifies ownership through the snapshot's epoch chain"). The consequence is
 * the honest one: a restored copy knows who owns the shelf, and it is not this
 * device — see  §4.7 for that state.
 */
export const EXCLUDED_FROM_BACKUP: ReadonlyArray<{ key: string; why: string }> = [
  {
    key: "deviceId",
    why: "the id this browser answers to; a restore keeps its own, or two devices share one",
  },
  {
    key: "deviceKeys",
    why: "the keypair that signs for this device. Not a confidentiality issue — a stolen device already reads every row — but two holders of one key are two devices claiming one roster slot, with no way to tell which one signed",
  },
  {
    key: "roomKey",
    why: "the credential to the OLD room; a restore mints its own, and this one would let a restored copy haunt a roster it is not on",
  },
];

/** Refuse a meta section that carries device identity. Exported so the import
 *  path and the suite use the same predicate the writer does. */
export function assertNoDeviceIdentity(
  meta: Record<string, unknown>,
  when: "write" | "read",
): void {
  for (const { key, why } of EXCLUDED_FROM_BACKUP) {
    if (Object.hasOwn(meta, key)) {
      throw new ExportError(
        "identity",
        when === "write"
          ? `refusing to put ${key} in a backup: ${why}`
          : `this archive carries ${key}; a backup never does, so it was not built by this app`,
      );
    }
  }
}

/** §15.9's number. Named, exported, and asserted by the suite: the iteration
 *  count is the whole cost of a password guess, so it must not drift quietly. */
export const KDF_ITERATIONS = 600_000;

/** Above this, §15.9 wants a warning: this transfer path is not a backup tier. */
export const SIZE_WARN_BYTES = 200 * 1024 * 1024;

const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const ENTRY_HEADER = "header.json";
const ENTRY_MANIFEST = "manifest.bin";
const ENTRY_META = "meta.json.bin";

export interface ExportOptions {
  /** Override only in tests: the default is the spec's 600 000. */
  iterations?: number;
  /** Injected so an archive is reproducible in a test. */
  now?: number;
  logMode?: LogMode;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromB64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function deriveKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password) as BufferSource,
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** `nonce || ciphertext`, the layout every `.bin` entry uses. */
async function seal(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: encoder.encode(aad) as BufferSource },
      key,
      plaintext as BufferSource,
    ),
  );
  const out = new Uint8Array(NONCE_BYTES + ciphertext.length);
  out.set(nonce, 0);
  out.set(ciphertext, NONCE_BYTES);
  return out;
}

async function open(key: CryptoKey, sealed: Uint8Array, aad: string): Promise<Uint8Array> {
  if (sealed.length <= NONCE_BYTES) throw new ExportError("truncated", `entry ${aad} is empty`);
  const nonce = sealed.subarray(0, NONCE_BYTES);
  const ciphertext = sealed.subarray(NONCE_BYTES);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: encoder.encode(aad) as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new Uint8Array(plaintext);
  } catch {
    // ONE message for a wrong password and for a doctored ciphertext: GCM cannot
    // tell them apart, and a reader that guessed would be lying to the user
    // about which of the two happened.
    throw new ExportError(
      "bad-password",
      `could not decrypt ${aad}: wrong password, or the archive was modified`,
    );
  }
}

const rowsEntry = (roomId: string) => `rooms/${roomId}/rows.json.bin`;
const opsEntry = (roomId: string) => `rooms/${roomId}/ops.jsonl.bin`;
const fileEntry = (roomId: string, hash: string) => `rooms/${roomId}/files/${hash}.enc`;

const rowsAad = (roomId: string) => `room:${roomId}:rows`;
const opsAad = (roomId: string) => `room:${roomId}:ops`;
const fileAad = (roomId: string, hash: string) => `room:${roomId}:file:${hash}`;

/** DEFLATE first, then describe. Compression happens on the plaintext because
 *  a GCM ciphertext is indistinguishable from random: compressing it would cost
 *  CPU and save nothing. */
/** Compress only when it PAYS. Media arrives already compressed — `capture.ts`
 *  downscales to WebP q0.8 per §8.1 — so deflating a photo spends CPU to save
 *  nothing on data that is already a compressed format, and can even grow it.
 *  The guard is a margin, not a ratio: a section that shrinks by three bytes is
 *  not worth a second code path. */
const COMPRESSION_MARGIN = 64;

async function packSection(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: string,
): Promise<{ sealed: Uint8Array; section: ExportSection }> {
  const deflated = deflateSync(plaintext);
  const compressed = deflated.length + COMPRESSION_MARGIN < plaintext.length;
  return {
    sealed: await seal(key, compressed ? deflated : plaintext, aad),
    section: {
      digest: await sha256Hex(plaintext),
      bytes: plaintext.length,
      codec: compressed ? "deflate" : "raw",
    },
  };
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUniqueRoomIds(rooms: ExportRoom[]): void {
  const seen = new Set<string>();
  for (const room of rooms) {
    if (seen.has(room.roomId)) {
      throw new ExportError("shape", `room ${room.roomId} appears twice in the archive`);
    }
    seen.add(room.roomId);
  }
}

/**
 * Build the archive bytes. Ordering is fixed (rooms sorted by id, files sorted
 * by hash) so two exports of the same store produce the same manifest order and
 * a diff of the plaintext sections is readable.
 */
export async function writeExportArchive(
  archive: ExportArchive,
  password: string,
  options: ExportOptions = {},
): Promise<{ bytes: Uint8Array; manifest: ExportManifest; warnings: string[] }> {
  if (password.length === 0) throw new ExportError("shape", "a password is required");
  assertUniqueRoomIds(archive.rooms);
  assertNoDeviceIdentity(archive.meta, "write");

  const iterations = options.iterations ?? KDF_ITERATIONS;
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await deriveKey(password, salt, iterations);

  const entries: Record<string, Uint8Array> = {};
  const manifestRooms: ExportManifestRoom[] = [];
  const rooms = [...archive.rooms].sort((a, b) => a.roomId.localeCompare(b.roomId));

  for (const room of rooms) {
    const rowsBytes = encoder.encode(JSON.stringify(room.rows));
    const opsBytes = encoder.encode(room.opsJsonl);
    const packedRows = await packSection(key, rowsBytes, rowsAad(room.roomId));
    const packedOps = await packSection(key, opsBytes, opsAad(room.roomId));
    entries[rowsEntry(room.roomId)] = packedRows.sealed;
    entries[opsEntry(room.roomId)] = packedOps.sealed;

    const files: ExportManifestRoom["files"] = [];
    for (const file of [...room.files].sort((a, b) => a.hash.localeCompare(b.hash))) {
      const packedFile = await packSection(key, file.bytes, fileAad(room.roomId, file.hash));
      entries[fileEntry(room.roomId, file.hash)] = packedFile.sealed;
      files.push({ hash: file.hash, ...packedFile.section });
    }

    manifestRooms.push({
      roomId: room.roomId,
      keyGen: room.keyGen,
      rows: packedRows.section,
      ops: packedOps.section,
      files,
    });
  }

  const metaBytes = encoder.encode(JSON.stringify(archive.meta));
  const packedMeta = await packSection(key, metaBytes, "meta");
  entries[ENTRY_META] = packedMeta.sealed;

  const manifest: ExportManifest = {
    v: 1,
    kind: "backup",
    createdAt: options.now ?? Date.now(),
    logMode: options.logMode ?? "full",
    meta: packedMeta.section,
    rooms: manifestRooms,
  };
  // The manifest is sealed AFTER every section it describes, because it is the
  // thing that carries their digests: a manifest written first would have to be
  // rewritten, and two writes to the same name is how a stale digest ships.
  entries[ENTRY_MANIFEST] = await seal(
    key,
    encoder.encode(JSON.stringify(manifest)),
    "manifest",
  );

  const header: ExportCryptoHeader = {
    v: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: toB64(salt),
  };
  // Plaintext, and therefore FIRST: a reader must be able to learn the KDF
  // parameters before it has a key, and a human unzipping the file can see the
  // format without being able to read a byte of the data.
  const zippable: Record<string, Uint8Array> = {
    [ENTRY_HEADER]: encoder.encode(JSON.stringify(header)),
    ...entries,
  };

  // Already-encrypted payloads do not compress; `level: 0` keeps the writer
  // honest about that instead of burning CPU on incompressible bytes.
  const bytes = zipSync(zippable, { level: 0 });
  const warnings: string[] = [];
  if (bytes.length > SIZE_WARN_BYTES) {
    warnings.push(
      `This export is ${(bytes.length / (1024 * 1024)).toFixed(0)} MB. Transferring it by hand is not a backup: keep it somewhere you trust.`,
    );
  }
  return { bytes, manifest, warnings };
}

/** Everything a reader can say about an archive before asking for a password. */
export function readExportHeader(bytes: Uint8Array): ExportCryptoHeader {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, { filter: (file) => file.name === ENTRY_HEADER });
  } catch {
    throw new ExportError("truncated", "this file is not a readable .owlshelf.zip archive");
  }
  const raw = entries[ENTRY_HEADER];
  if (!raw) throw new ExportError("missing-entry", "the archive has no header.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(raw));
  } catch {
    throw new ExportError("shape", "header.json is not JSON");
  }
  if (!isRecord(parsed) || parsed.v !== 1) {
    throw new ExportError("version", "this archive was written by a newer version of the app");
  }
  if (
    parsed.kdf !== "PBKDF2-SHA256" ||
    parsed.cipher !== "AES-256-GCM" ||
    typeof parsed.iterations !== "number" ||
    typeof parsed.salt !== "string"
  ) {
    throw new ExportError("shape", "header.json does not describe a supported archive");
  }
  return parsed as unknown as ExportCryptoHeader;
}

export interface ReadExportResult {
  archive: ExportArchive;
  manifest: ExportManifest;
  warnings: string[];
}

/**
 * Decrypt and verify. Every check is fatal: a partially trusted archive is how
 * "imported 900 of 1000 rows" happens.
 */
export async function readExportArchive(
  bytes: Uint8Array,
  password: string,
): Promise<ReadExportResult> {
  const header = readExportHeader(bytes);

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch {
    throw new ExportError("truncated", "the archive is cut short or corrupt");
  }

  const salt = fromB64(header.salt);
  if (salt.length !== SALT_BYTES) throw new ExportError("shape", "header salt has the wrong length");
  const key = await deriveKey(password, salt, header.iterations);

  const sealedManifest = entries[ENTRY_MANIFEST];
  if (!sealedManifest) throw new ExportError("missing-entry", "the archive has no manifest");

  // The manifest is authenticated first: until it verifies, every name and
  // digest it claims is untrusted, so nothing else is even parsed.
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(decoder.decode(await open(key, sealedManifest, "manifest"))) as ExportManifest;
  } catch (error) {
    if (error instanceof ExportError) throw error;
    throw new ExportError("shape", "the manifest is not JSON");
  }
  if (!isRecord(manifest) || manifest.v !== 1 || !Array.isArray(manifest.rooms)) {
    throw new ExportError("version", "the manifest was written by a newer version of the app");
  }
  if (manifest.kind !== "backup") {
    // A snapshot restores INTO its room, a backup re-roots into a new one.
    // Treating one as the other either strands the data behind a trust root
    // nobody holds, or silently forks a room a peer still needs.
    throw new ExportError(
      "version",
      `this archive is a ${String(manifest.kind)}, which this version cannot restore`,
    );
  }

  const expected = new Set<string>([ENTRY_HEADER, ENTRY_MANIFEST, ENTRY_META]);
  for (const room of manifest.rooms) expected.add(rowsEntry(room.roomId));
  for (const room of manifest.rooms) expected.add(opsEntry(room.roomId));
  for (const room of manifest.rooms) {
    for (const file of room.files) expected.add(fileEntry(room.roomId, file.hash));
  }
  for (const name of Object.keys(entries)) {
    // An entry nobody declared is either a smuggling attempt or a writer bug.
    // Both are refusals: an importer that ignored it would report success over
    // an archive it did not fully understand.
    if (!expected.has(name)) {
      throw new ExportError("unexpected-entry", `the archive carries an undeclared entry: ${name}`);
    }
  }
  for (const name of expected) {
    if (!entries[name]) throw new ExportError("missing-entry", `the archive is missing ${name}`);
  }
  for (const room of manifest.rooms) {
    if (room.keyGen < 1) throw new ExportError("shape", `room ${room.roomId} has no key generation`);
  }

  async function section(
    entryName: string,
    aad: string,
    expectedSection: ExportSection,
  ): Promise<Uint8Array> {
    const sealed = await open(key, entries[entryName]!, aad);
    let plaintext: Uint8Array;
    if (expectedSection.codec === "raw") {
      // Stored uncompressed because compressing it did not pay: media arrives
      // already deflated by the capture pipeline (§8.1).
      plaintext = sealed;
    } else if (expectedSection.codec === "deflate") {
      try {
        plaintext = inflateSync(sealed);
      } catch {
        throw new ExportError("tampered", `${aad} is not a valid compressed section`);
      }
    } else {
      throw new ExportError("shape", `${aad} uses an unknown codec`);
    }
    if (plaintext.length !== expectedSection.bytes) {
      throw new ExportError("tampered", `${aad} is the wrong size`);
    }
    if ((await sha256Hex(plaintext)) !== expectedSection.digest) {
      throw new ExportError("tampered", `${aad} does not match the manifest digest`);
    }
    return plaintext;
  }

  const warnings: string[] = [];
  const metaBytes = await section(ENTRY_META, "meta", manifest.meta);
  const meta = JSON.parse(decoder.decode(metaBytes)) as Record<string, unknown>;
  assertNoDeviceIdentity(meta, "read");

  const rooms: ExportRoom[] = [];
  for (const room of manifest.rooms) {
    const rowsBytes = await section(rowsEntry(room.roomId), rowsAad(room.roomId), room.rows);
    const opsBytes = await section(opsEntry(room.roomId), opsAad(room.roomId), room.ops);
    const files: ExportFile[] = [];
    for (const file of room.files) {
      const plaintext = await section(
        fileEntry(room.roomId, file.hash),
        fileAad(room.roomId, file.hash),
        file,
      );
      files.push({ hash: file.hash, bytes: plaintext });
    }
    const rows = JSON.parse(decoder.decode(rowsBytes)) as unknown;
    if (!isRecord(rows)) throw new ExportError("shape", `room ${room.roomId} rows are not an object`);
    rooms.push({
      roomId: room.roomId,
      keyGen: room.keyGen,
      rows: rows as Record<string, unknown[]>,
      opsJsonl: decoder.decode(opsBytes),
      files,
    });
  }

  return { archive: { meta, rooms }, manifest, warnings };
}
