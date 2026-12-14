/**
 * legacyNotice.ts — DISCLOSURE, not migration (plan §6.1 rule 10, 2026-11-24).
 *
 * The deployed app — `main` — stored a shelf in raw IndexedDB: database
 * `inventoryDB`, one `items` store, rows shaped
 * `{ id, name, condition: number, description }`. This build uses a different
 * database (`owlshelf-db`) with a different row shape, and the owner decided
 * (2026-11-24) that the old one is NOT carried over: it is mostly seeded demo
 * data, the seed was removed on `feat/no-demo-seed`, and `condition` has no v2
 * equivalent. Inventing a mapping to carry demo rows costs more than it buys.
 *
 * What replaces the migration is three sentences of policy, and this module is
 * their whole implementation:
 *
 *  1. **Never read it as data and never delete it.** `inventoryDB` stays on
 *     disk, at its own version, untouched. Nothing here upgrades, writes,
 *     repairs or deletes — not even "to clean up". A user's only copy of
 *     something deserves to be left exactly where it is.
 *  2. **Detect and disclose.** If the browser has legacy rows, say so plainly
 *     and once.
 *  3. **Offer the bytes.** A JSON dump behind a download button is what makes
 *     "we did not migrate" honest instead of lossy. The dump is produced by
 *     READS ONLY and is never written back into the app.
 *
 * ── The trap this module exists inside ────────────────────────────────────
 *
 * `indexedDB.open(name)` with NO version still runs `onupgradeneeded` for a
 * database that does not exist, so a naive "open it and look" CREATES an empty
 * `inventoryDB` at version 1. `indexedDB.databases()` answers existence without
 * touching anything, so it is always tried first. Where it is missing, the
 * probe opens anyway — deliberately without an upgrade handler, so it creates
 * nothing that could be mistaken for the legacy store — and a creation
 * (`oldVersion === 0`) is reported as ABSENT without a single write.
 *
 * Every handle is closed on every path, including the error paths: a connection
 * left open would block the legacy app's own upgrade forever, which would turn
 * a disclosure into a data-access bug.
 */

export const LEGACY_DB_NAME = "inventoryDB";
export const LEGACY_STORE = "items";

/** A row as the deployed app stored it. Deliberately loose: this is foreign
 *  data and only the dump's identity is typed. */
export type LegacyRow = Record<string, unknown>;

export interface LegacyDetection {
  /** The legacy database exists AND has an `items` store. */
  present: boolean;
  /** Rows in that store. Zero when `present` is false. */
  count: number;
  /**
   * False when the browser cannot be asked without creating something — i.e.
   * `indexedDB.databases()` is missing AND a probe would have created the
   * database. Reported so a caller never renders "no old data" over an
   * unanswered question.
   */
  checked: boolean;
}

export interface LegacyDump {
  /** The bytes to hand the user, pretty-printed for a human to inspect. */
  text: string;
  /** Suggested file name, dated. */
  filename: string;
  count: number;
}

const PROBE_TIMEOUT_MS = 2_000;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

/** `indexedDB.databases()` where the browser has it. `null` means "cannot ask". */
async function listDatabaseNames(): Promise<string[] | null> {
  if (typeof indexedDB.databases !== "function") return null;
  try {
    const listed = await indexedDB.databases();
    return listed.map((info) => info.name ?? "").filter((name) => name !== "");
  } catch {
    return null;
  }
}

interface Probe {
  db: IDBDatabase | null;
  /** True when the probe itself created the database (`oldVersion === 0`). */
  created: boolean;
}

/**
 * Open the legacy database WITHOUT a version, and never upgrade it.
 *
 * A versioned open would run an upgrade transaction, and an upgrade is a write
 * to the user's only copy. `onupgradeneeded` is observed only so a creation can
 * be recognised and reported as absence.
 */
function probeLegacy(): Promise<Probe> {
  return new Promise((resolve) => {
    let created = false;
    let settled = false;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      resolve({ db, created });
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(LEGACY_DB_NAME);
    } catch {
      finish(null);
      return;
    }
    request.onupgradeneeded = (event) => {
      // No stores are created here on purpose: the probe must not fabricate
      // anything a later reader could mistake for legacy data.
      if (event.oldVersion === 0) created = true;
    };
    request.onerror = () => finish(null);
    request.onblocked = () => finish(null);
    request.onsuccess = () => {
      const db = request.result;
      // `onblocked` can fire after success in some engines. One close, always.
      if (settled) {
        db.close();
        return;
      }
      finish(db);
    };
    // A fake or wedged engine must not hang the app's first paint.
    setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ db: null, created });
    }, PROBE_TIMEOUT_MS);
  });
}

function closeQuietly(db: IDBDatabase | null): void {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
}

/** Count `items` with a READ-ONLY transaction. Resolves 0 when unreadable. */
function countItems(db: IDBDatabase): Promise<number> {
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(LEGACY_STORE, "readonly");
    } catch {
      resolve(0);
      return;
    }
    const request = tx.objectStore(LEGACY_STORE).count();
    request.onsuccess = () => resolve(Number(request.result) || 0);
    request.onerror = () => resolve(0);
    tx.onabort = () => resolve(0);
  });
}

/**
 * Does this browser hold data from the older version of the app?
 *
 * Never writes, never upgrades, never deletes. `checked: false` is the honest
 * answer when a probe would have created the database to find out.
 */
export async function detectLegacyInventory(): Promise<LegacyDetection> {
  if (!hasIndexedDb()) return { present: false, count: 0, checked: true };

  const names = await listDatabaseNames();
  if (names !== null && !names.includes(LEGACY_DB_NAME)) {
    return { present: false, count: 0, checked: true };
  }

  const { db, created } = await probeLegacy();
  try {
    if (!db) return { present: false, count: 0, checked: false };
    // `db` was created BY THIS PROBE, so it cannot hold the legacy store.
    // Absence, proven without deleting the artifact — deletion is the one
    // write this module must never make.
    if (created) return { present: false, count: 0, checked: names !== null };
    if (!db.objectStoreNames.contains(LEGACY_STORE)) {
      return { present: false, count: 0, checked: true };
    }
    const count = await countItems(db);
    return { present: count > 0, count, checked: true };
  } finally {
    closeQuietly(db);
  }
}

/** Read every legacy row, READ-ONLY. The only way this module touches the data. */
export async function dumpLegacyInventory(): Promise<LegacyDump | null> {
  if (!hasIndexedDb()) return null;

  const names = await listDatabaseNames();
  if (names !== null && !names.includes(LEGACY_DB_NAME)) return null;

  const { db, created } = await probeLegacy();
  try {
    if (!db || created) return null;
    if (!db.objectStoreNames.contains(LEGACY_STORE)) return null;

    const rows = await new Promise<LegacyRow[]>((resolve) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(LEGACY_STORE, "readonly");
      } catch {
        resolve([]);
        return;
      }
      const request = tx.objectStore(LEGACY_STORE).getAll();
      request.onsuccess = () => resolve((request.result as LegacyRow[]) ?? []);
      request.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    });
    // A zero-row dump is not worth a download, and offering one would imply
    // there is something to keep.
    if (rows.length === 0) return null;

    const at = new Date();
    const body = {
      application: "owlshelf",
      kind: "legacy-inventory-dump",
      note: "Data from an older version of Owlshelf. It was not imported; this is a copy of the bytes as they were stored.",
      database: LEGACY_DB_NAME,
      store: LEGACY_STORE,
      exportedAt: at.toISOString(),
      count: rows.length,
      items: rows,
    };
    const filename = `owlshelf-legacy-inventory-${at.toISOString().slice(0, 10)}.json`;
    return { text: JSON.stringify(body, null, 2), filename, count: rows.length };
  } finally {
    closeQuietly(db);
  }
}
