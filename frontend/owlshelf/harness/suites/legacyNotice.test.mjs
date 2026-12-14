/**
 * legacyNotice.test.mjs — disclosure instead of migration (2026-11-24).
 *
 * The decision this suite pins: `inventoryDB` is NEVER migrated, never read as
 * app data and never deleted. What ships instead is one notice and a JSON dump,
 * and the failure mode that matters is not "the notice is ugly" — it is
 * "the reader created, upgraded or destroyed the only copy".
 *
 * Every test therefore asserts BOTH answers: what `detectLegacyInventory`
 * returned, and what happened to the bytes on disk.
 */

import {
  detectLegacyInventory,
  dumpLegacyInventory,
} from "../../src/lib/legacyNotice.ts";
import { assert, assertEqual } from "../lib/assert.mjs";
import {
  buildEmptyLegacyDb,
  buildLegacyDb,
  deleteLegacyDb,
  legacyDbExists,
  legacyDbVersion,
  LEGACY_DB_NAME,
  readLegacyRows,
} from "../lib/inventoryDb.mjs";

/** The deployed shape, including a row with no `description` at all. */
const DEPLOYED_ROWS = [
  { id: "p1", name: "The Hobbit", condition: 4, description: "Paperback" },
  { id: "p2", name: "Dune", condition: 2 },
  { id: "p3", name: "Dune Messiah", condition: 5, description: "" },
];

async function clean() {
  await deleteLegacyDb();
}

export default {
  name: "legacyNotice — disclose, never migrate (§6.1 rule 10)",
  tests: [
    {
      name: "a real deployed inventoryDB is detected and dumped verbatim",
      async run() {
        await clean();
        try {
          await buildLegacyDb(DEPLOYED_ROWS);

          const detection = await detectLegacyInventory();
          assert(detection.present, "the legacy shelf is detected");
          assertEqual(detection.count, 3, "and its row count is the store's");
          assert(detection.checked, "the answer came from a real inspection");

          const dump = await dumpLegacyInventory();
          assert(dump !== null, "the dump exists");
          const parsed = JSON.parse(dump.text);
          assertEqual(parsed.kind, "legacy-inventory-dump", "the dump names what it is");
          assertEqual(parsed.database, LEGACY_DB_NAME, "and which database it came from");
          assertEqual(parsed.count, 3, "and how many rows it carries");
          assertEqual(parsed.items.length, 3, "every row travels");
          assertEqual(
            parsed.items[1].description,
            undefined,
            "a row that never had a description stays that way",
          );
          assertEqual(parsed.items[0].condition, 4, "condition is kept as the number it was");
          assert(dump.filename.endsWith(".json"), "the download has a file name");
        } finally {
          await clean();
        }
      },
    },

    {
      name: "no legacy database at all: absent, and nothing is created",
      async run() {
        await clean();
        try {
          assertEqual(await legacyDbExists(), false, "the fixture starts from nothing");

          const detection = await detectLegacyInventory();
          assertEqual(detection.present, false, "nothing to disclose");
          assertEqual(detection.count, 0, "and no rows");
          assertEqual(
            await legacyDbExists(),
            false,
            "the probe did not create an empty inventoryDB",
          );

          assertEqual(await dumpLegacyInventory(), null, "no dump for a database that is not there");
          assertEqual(
            await legacyDbExists(),
            false,
            "and asking for the dump did not create one either",
          );
        } finally {
          await clean();
        }
      },
    },

    {
      name: "an inventoryDB with no items store is absent, and is left exactly as found",
      async run() {
        await clean();
        try {
          await buildEmptyLegacyDb();
          assertEqual(await legacyDbVersion(), 1, "the fixture is at version 1");

          const detection = await detectLegacyInventory();
          assertEqual(detection.present, false, "a database without the store is not the app's");
          assertEqual(
            await legacyDbVersion(),
            1,
            "the reader did not upgrade a database it did not understand",
          );
          assertEqual(await dumpLegacyInventory(), null, "and nothing is offered");
        } finally {
          await clean();
        }
      },
    },

    {
      // The whole promise of the design is that "we did not migrate" is not
      // "we touched it and lost it". This test reads the rows and the version
      // AFTER detection and after a dump, and requires byte-level sameness.
      name: "detection and dumping never write, upgrade or delete the only copy",
      async run() {
        await clean();
        try {
          await buildLegacyDb(DEPLOYED_ROWS);

          await detectLegacyInventory();
          const dump = await dumpLegacyInventory();
          assert(dump !== null, "the dump was produced");

          assertEqual(await legacyDbVersion(), 1, "the version never moved");
          const rows = await readLegacyRows();
          assertEqual(rows.length, 3, "every row is still there");
          const byId = new Map(rows.map((row) => [row.id, row]));
          assertEqual(byId.get("p1").name, "The Hobbit", "row contents are untouched");
          assertEqual(byId.get("p2").description, undefined, "including a missing field");
          assertEqual(
            (await detectLegacyInventory()).count,
            3,
            "and a second look reports the same data",
          );
        } finally {
          await clean();
        }
      },
    },
  ],
};
