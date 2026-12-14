/**
 * exportFormat.test.mjs — the export CONTAINER (§15.9, gate F, first slice).
 *
 * Gate F asks for "tampered/truncated/duplicate imports rejected or safely
 * reported". This suite is the container half of that sentence: it does not
 * know what a room is, only that a byte of it cannot be moved, dropped, renamed
 * or swapped without the reader refusing.
 *
 * The refusals are the point. A happy-path round trip proves the writer and
 * reader agree; every other test proves an archive that has been touched does
 * not get to look like one that has not.
 */

import { collectExportBlobs } from "../../src/lib/exportBlobs.ts";
import {
  ExportError,
  EXCLUDED_FROM_BACKUP,
  KDF_ITERATIONS,
  assertNoDeviceIdentity,
  readExportArchive,
  readExportHeader,
  writeExportArchive,
} from "../../src/lib/exportFormat.ts";
import { assert, assertEqual } from "../lib/assert.mjs";

const PASSWORD = "correct horse battery staple";
/** Two rooms so a SWAP between them is expressible; one file each. */
const ROWS_TEXT = {
  items: [
    { id: "item-1", name: "Book", locationId: "loc-1", deletedAt: null },
    { id: "item-2", name: "Gone", locationId: "loc-1", deletedAt: 1700000000000 },
  ],
  locations: [{ id: "loc-1", name: "Shelf A", icon: "📦" }],
};

function bytesOf(text) {
  return new TextEncoder().encode(text);
}

function archiveFixture(overrides = {}) {
  return {
    meta: { schemaNote: "frozen", prefs: "done" },
    rooms: [
      {
        roomId: "room-a",
        keyGen: 2,
        rows: ROWS_TEXT,
        opsJsonl: '{"opId":"op-1","table":"items"}\n{"opId":"op-2","table":"items"}',
        files: [{ hash: "aa11", bytes: new Uint8Array([0, 255, 128, 7]) }],
      },
      {
        roomId: "room-b",
        keyGen: 1,
        rows: { items: [] },
        opsJsonl: "",
        files: [{ hash: "bb22", bytes: bytesOf("second room blob") }],
      },
    ],
    ...overrides,
  };
}

/** A cheap iteration count: PBKDF2 at 600 000 would dominate the suite's time.
 *  The real constant is asserted separately, so lowering it here cannot hide a
 *  drift in the shipped number. */
const FAST = { iterations: 1_000, now: 1_700_000_000_000 };

async function expectError(promise, code, message) {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof ExportError, `${message}: threw an ExportError`);
    assertEqual(error.code, code, `${message}: ${code}`);
    return error;
  }
  throw new Error(`${message}: expected a refusal, got success`);
}

/** Rebuild a zip from its entries, so a test can doctor one entry. */
async function repack(bytes, edit) {
  const { unzipSync, zipSync } = await import("fflate");
  const entries = unzipSync(bytes);
  await edit(entries);
  return zipSync(entries, { level: 0 });
}

export default {
  name: "exportFormat — the export container (§15.9)",
  tests: [
    {
      // An export is a copy of a SHELF, not of a DEVICE. Carrying `deviceId` or
      // `deviceKeys` would mint a second physical device with the same id and
      // the same signing key: the roster sees one device where there are two,
      // and "restore from backup" becomes "clone an owner".
      name: "device identity is refused at both ends: it is a backup, not a clone",
      async run() {
        for (const { key } of EXCLUDED_FROM_BACKUP) {
          // Writer side: a caller that hands identity over is a bug, not a
          // preference, and it fails before a single byte is sealed.
          const doctored = archiveFixture({ meta: { [key]: "secret" } });
          const error = await expectError(
            writeExportArchive(doctored, PASSWORD, FAST),
            "identity",
            `write with ${key}`,
          );
          assert(error.message.includes(key), `the refusal names ${key}`);

          // Reader side, as the same predicate: an archive that carries it was
          // not built by this app, whatever its header claims.
          await expectError(
            Promise.resolve().then(() => assertNoDeviceIdentity({ [key]: "secret" }, "read")),
            "identity",
            `read with ${key}`,
          );
        }

        // Provenance travels; credentials do not.  is what lets a
        // restore say "this came from Dana's shelf" without believing it.
        const withProvenance = archiveFixture({
          meta: { ownerPub: "PUB", ownerDeviceId: "dev-x", name: "Dana's shelf" },
        });
        const { bytes } = await writeExportArchive(withProvenance, PASSWORD, FAST);
        const { archive } = await readExportArchive(bytes, PASSWORD);
        assertEqual(archive.meta.ownerPub, "PUB", "provenance travels with the data");
      },
    },
    {
      // A backup is the restore point, not a stream to catch up from, so its
      // blobs may be compressed as hard as the codec allows. That only works
      // BEFORE encryption: a GCM ciphertext is indistinguishable from random,
      // so compressing after sealing costs CPU and saves nothing. This test is
      // what distinguishes the two orders — a highly repetitive blob must shrink.
      name: "sections are compressed, and compressed before they are sealed",
      async run() {
        const repetitive = new Uint8Array(64 * 1024); // 64 KiB of zeros
        const fixture = archiveFixture({
          rooms: [
            {
              roomId: "room-big",
              keyGen: 1,
              rows: { items: [{ id: "item-1", note: "x".repeat(50_000) }] },
              opsJsonl: "",
              files: [{ hash: "cc33", bytes: repetitive }],
            },
          ],
        });
        const { bytes, manifest } = await writeExportArchive(fixture, PASSWORD, FAST);
        const blob = manifest.rooms[0].files[0];

        // The manifest describes the PLAINTEXT, so the digest still means the
        // data and not the container.
        assertEqual(blob.bytes, repetitive.length, "the manifest reports plaintext size");
        assertEqual(blob.codec, "deflate", "and names the codec, so a reader never guesses");
        assert(
          bytes.length < repetitive.length / 2,
          `compressed archive is ${bytes.length} bytes for a ${repetitive.length}-byte blob`,
        );

        const { archive } = await readExportArchive(bytes, PASSWORD);
        const restored = archive.rooms[0].files[0].bytes;
        assertEqual(restored.length, repetitive.length, "the blob inflates back to full size");
        assertEqual(restored[0], 0, "and its bytes are intact");
      },
    },
    {
      // Media is already compressed by the capture pipeline (§8.1: WebP q0.8),
      // so deflating it again spends CPU to save nothing. Random bytes are the
      // stand-in for that: they are what a compressed image looks like to a
      // deflate encoder. The archive must notice and store it raw.
      name: "already-compressed media is stored raw rather than deflated pointlessly",
      async run() {
        const noise = new Uint8Array(4096);
        crypto.getRandomValues(noise);
        const fixture = archiveFixture({
          rooms: [
            {
              roomId: "room-photo",
              keyGen: 1,
              rows: { items: [] },
              opsJsonl: "",
              files: [{ hash: "dd44", bytes: noise }],
            },
          ],
        });

        const { bytes, manifest } = await writeExportArchive(fixture, PASSWORD, FAST);
        const blob = manifest.rooms[0].files[0];
        assertEqual(blob.codec, "raw", "incompressible data is not wrapped in deflate");
        assertEqual(blob.bytes, noise.length, "the manifest still reports plaintext size");

        const { archive } = await readExportArchive(bytes, PASSWORD);
        assertEqual(
          Array.from(archive.rooms[0].files[0].bytes.subarray(0, 8)).join(","),
          Array.from(noise.subarray(0, 8)).join(","),
          "and the bytes come back untouched",
        );
      },
    },
    {
      // The blob-compaction step of the export path (§8.3, gate F). A room's
      // `files` store holds every blob ever stored; a backup carries the ones the
      // rows actually name, once each — and reports a referenced blob that is
      // gone instead of shipping a hole.
      name: "blob selection keeps referenced media once and reports the gaps",
      async run() {
        const rows = [
          { id: "item-1", name: "Two photos", imageUrl: "idb://aaaa" },
          { id: "item-2", name: "Same photo", imageUrl: "idb://aaaa" },
          {
            id: "item-3",
            name: "Nested",
            gallery: ["idb://bbbb", { thumb: "idb://cccc" }],
            note: "not a blob",
          },
          { id: "item-4", name: "Deleted photo", imageUrl: null, deletedAt: 123 },
          { id: "item-5", name: "Dangling", imageUrl: "idb://gone" },
        ];
        const files = [
          { hash: "aaaa", bytes: new Uint8Array([1, 2]) },
          { hash: "bbbb", bytes: new Uint8Array([3]) },
          { hash: "cccc", bytes: new Uint8Array([4, 5, 6]) },
          { hash: "dead", bytes: new Uint8Array([9, 9]) }, // orphaned by item-4
          { hash: "aaaa", bytes: new Uint8Array([1, 2]) }, // duplicate entry
        ];

        const selection = collectExportBlobs(rows, files);
        assertEqual(
          selection.included.map((file) => file.hash).join(","),
          "aaaa,bbbb,cccc",
          "one entry per referenced hash, sorted",
        );
        assertEqual(selection.included.length, 3, "a shared photo is stored once");
        assertEqual(selection.bytes, 6, "the recorded size is the plaintext total");
        // Gate F: sole-copy loss reports "not backed up", never a silent success.
        assertEqual(selection.missing.join(","), "gone", "a referenced blob with no bytes is named");
        assertEqual(selection.orphanCount, 1, "unreferenced bytes are excluded but counted");

        // And the selection is a valid archive: round-trips through the container.
        const { bytes } = await writeExportArchive(
          { meta: {}, rooms: [{ roomId: "room-media", keyGen: 1, rows: { items: rows }, opsJsonl: "", files: selection.included }] },
          PASSWORD,
          FAST,
        );
        const { archive } = await readExportArchive(bytes, PASSWORD);
        assertEqual(archive.rooms[0].files.length, 3, "the archive carries exactly the selection");
      },
    },
    {
      name: "the shipped KDF parameters",
      async run() {
        // The iteration count is the cost of a password guess. It is a spec
        // number, not a tuning knob, so it is pinned here rather than trusted.
        assertEqual(KDF_ITERATIONS, 600_000, "PBKDF2 iterations match §15.9");
      },
    },
    {
      name: "a whole archive round-trips, blobs and all",
      async run() {
        const fixture = archiveFixture();
        const { bytes, manifest } = await writeExportArchive(fixture, PASSWORD, FAST);

        assert(bytes.length > 0, "wrote bytes");
        assertEqual(manifest.logMode, "full", "logMode defaults to the pre-compaction form");
        // Declared, not inferred: a backup re-roots on restore; a future
        // `room-snapshot` must never be readable as one. The reader refuses any
        // other kind before it decrypts a section (code-read here, because this
        // writer cannot produce one).
        assertEqual(manifest.kind, "backup", "the archive declares what it is");
        assertEqual(manifest.rooms.length, 2, "both rooms are described");

        // The header is readable WITHOUT the password, and carries no secret.
        const header = readExportHeader(bytes);
        assertEqual(header.kdf, "PBKDF2-SHA256", "kdf is in the clear");
        assertEqual(header.iterations, FAST.iterations, "the reader learns the iteration count");
        assertEqual(header.cipher, "AES-256-GCM", "cipher is in the clear");
        assertEqual(header.salt.length > 0, true, "and the salt");

        const { archive, manifest: readBack } = await readExportArchive(bytes, PASSWORD);
        assertEqual(readBack.createdAt, FAST.now, "createdAt survives");
        assertEqual(archive.meta.schemaNote, "frozen", "meta round-trips");
        assertEqual(archive.rooms.length, 2, "both rooms come back");

        const a = archive.rooms.find((room) => room.roomId === "room-a");
        assertEqual(a.keyGen, 2, "keyGen survives");
        assertEqual(a.rows.items.length, 2, "rows survive, tombstones included");
        assertEqual(a.rows.items[1].deletedAt, 1700000000000, "a tombstone keeps its timestamp");
        assertEqual(a.opsJsonl.split("\n").length, 2, "ops survive as JSON lines");
        // Every byte value, including the ones a JSON round trip would eat.
        assertEqual(Array.from(a.files[0].bytes).join(","), "0,255,128,7", "binary blob is intact");

        const b = archive.rooms.find((room) => room.roomId === "room-b");
        assertEqual(new TextDecoder().decode(b.files[0].bytes), "second room blob", "and so is the other");
      },
    },
    {
      name: "a wrong password is refused, and cannot be told from tampering",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const error = await expectError(
          readExportArchive(bytes, "not the password"),
          "bad-password",
          "wrong password",
        );
        assert(/wrong password, or the archive was modified/.test(error.message), "one message, both causes");
      },
    },
    {
      name: "a flipped ciphertext byte fails the tag, not the digest",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const doctored = await repack(bytes, (entries) => {
          const name = Object.keys(entries).find((key) => key.endsWith("rows.json.bin"));
          const entry = entries[name];
          entry[entry.length - 1] ^= 0x01;
        });
        // The AAD binds the path and the GCM tag binds the bytes, so corruption
        // is caught by the tag before any digest is consulted.
        await expectError(readExportArchive(doctored, PASSWORD), "bad-password", "flipped byte");
      },
    },
    {
      name: "two rooms' sections cannot be swapped — the AAD is what stops it",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const swapped = await repack(bytes, (entries) => {
          const a = entries["rooms/room-a/rows.json.bin"];
          entries["rooms/room-a/rows.json.bin"] = entries["rooms/room-b/rows.json.bin"];
          entries["rooms/room-b/rows.json.bin"] = a;
        });
        // Without per-path AAD this archive would decrypt cleanly and restore
        // room B's rows into room A. That is the failure this test exists for.
        await expectError(readExportArchive(swapped, PASSWORD), "bad-password", "swapped sections");
      },
    },
    {
      name: "an undeclared entry is refused, never ignored",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const smuggled = await repack(bytes, (entries) => {
          entries["rooms/room-a/extra.bin"] = new Uint8Array([1, 2, 3]);
        });
        await expectError(
          readExportArchive(smuggled, PASSWORD),
          "unexpected-entry",
          "smuggled entry",
        );
      },
    },
    {
      name: "a missing section is refused by name",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const missing = await repack(bytes, (entries) => {
          delete entries["rooms/room-a/ops.jsonl.bin"];
        });
        const error = await expectError(readExportArchive(missing, PASSWORD), "missing-entry", "missing ops");
        assert(error.message.includes("room-a"), "the refusal names the section");
      },
    },
    {
      name: "a cut-short file is refused as truncated, not parsed",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const half = bytes.subarray(0, Math.floor(bytes.length / 2));
        await expectError(readExportArchive(half, PASSWORD), "truncated", "truncated archive");
        // Header-only read of a cut file fails the same way, never with a crash.
        try {
          readExportHeader(half);
          throw new Error("expected a refusal from a truncated header read");
        } catch (error) {
          assert(error instanceof ExportError, "a truncated header read is an ExportError");
        }
      },
    },
    {
      name: "a newer archive version is refused before any decryption",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, FAST);
        const future = await repack(bytes, (entries) => {
          entries["header.json"] = bytesOf(
            JSON.stringify({ v: 99, kdf: "PBKDF2-SHA256", iterations: 1, cipher: "AES-256-GCM", salt: "AA==" }),
          );
        });
        await expectError(readExportArchive(future, PASSWORD), "version", "future version");
      },
    },
    {
      name: "duplicate room ids and an empty password are refused at write time",
      async run() {
        const twice = archiveFixture({
          rooms: [
            { roomId: "dup", keyGen: 1, rows: {}, opsJsonl: "", files: [] },
            { roomId: "dup", keyGen: 1, rows: {}, opsJsonl: "", files: [] },
          ],
        });
        await expectError(writeExportArchive(twice, PASSWORD, FAST), "shape", "duplicate room id");
        await expectError(writeExportArchive(archiveFixture(), "", FAST), "shape", "empty password");
      },
    },
    {
      name: "logMode is carried, because a post-compaction export is an anchor not a history",
      async run() {
        const { bytes } = await writeExportArchive(archiveFixture(), PASSWORD, {
          ...FAST,
          logMode: "snapshot+tail",
        });
        const { manifest } = await readExportArchive(bytes, PASSWORD);
        assertEqual(manifest.logMode, "snapshot+tail", "the import can tell it is not full history");
      },
    },
  ],
};
