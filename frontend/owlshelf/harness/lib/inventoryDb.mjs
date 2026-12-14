/**
 * inventoryDb.mjs — a REAL `inventoryDB`, built the way `main` built it.
 *
 * The deployed app (raw IndexedDB, `frontend/owlshelf/src/data/database.ts` on
 * `main`) opened `inventoryDB` at version 1 and created one store:
 * `items`, keyPath `id`, rows shaped
 * `{ id, name, condition: number, description }`. Nothing about that shape is
 * restated in the reader, so the fixture is the only place it lives in the
 * harness — and it is written through raw IDB, not Dexie, exactly as the
 * deployed bundle did.
 *
 * ── The hang rule ────────────────────────────────────────────────────────
 *
 * A draft of this fixture HUNG under `fake-indexeddb` instead of failing, and
 * an unsettled promise inside a suite takes the whole run down. So:
 *
 *  - every connection is closed on every path (`finally`, and after `onerror`);
 *  - `deleteDatabase` is raced against a hard timeout — a delete blocked by a
 *    live connection evidently does not settle under this fake;
 *  - a versionless `open()` is never used to probe: opening a missing database
 *    without a version runs `onupgradeneeded` and creates it.
 *
 * `deleteLegacyDb` is exported because the reader under test hardcodes the
 * database NAME (it has to — that is the deployed name). Tests therefore
 * serialise through one fixture and clean up after themselves.
 */

import "fake-indexeddb/auto";

export const LEGACY_DB_NAME = "inventoryDB";
export const LEGACY_STORE = "items";

const TIMEOUT_MS = 2_000;

function withTimeout(promise, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Database names the engine knows about, without opening any of them. */
export async function listLegacyNames() {
  const listed = await indexedDB.databases();
  return listed.map((info) => info.name ?? "").filter(Boolean);
}

export async function legacyDbExists() {
  return (await listLegacyNames()).includes(LEGACY_DB_NAME);
}

/**
 * Delete `inventoryDB` if it is there. Never hangs: a delete that cannot
 * settle is raced out, because a stuck promise is worse than a stale db.
 */
export async function deleteLegacyDb() {
  if (!(await legacyDbExists())) return;
  const request = indexedDB.deleteDatabase(LEGACY_DB_NAME);
  await withTimeout(
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("deleteDatabase failed"));
      request.onblocked = () => {
        /* raced out below if it never settles */
      };
    }),
    "deleteDatabase(inventoryDB)",
  );
}

/**
 * Build the deployed schema: version 1, one `items` store, keyPath `id`.
 *
 * `rows` are written through raw IDB in the DEPLOYED shape. A row may omit
 * `description` — the reader must not assume it exists.
 */
export async function buildLegacyDb(rows) {
  const request = indexedDB.open(LEGACY_DB_NAME, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(LEGACY_STORE)) {
      db.createObjectStore(LEGACY_STORE, { keyPath: "id" });
    }
  };
  const db = await withTimeout(
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    }),
    "open(inventoryDB, 1)",
  );

  try {
    const tx = db.transaction(LEGACY_STORE, "readwrite");
    const store = tx.objectStore(LEGACY_STORE);
    for (const row of rows) store.put(row);
    await withTimeout(
      new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("write failed"));
        tx.onabort = () => reject(tx.error ?? new Error("write aborted"));
      }),
      "write inventoryDB rows",
    );
  } finally {
    db.close();
  }
}

/** An `inventoryDB` with NO data store at all — present, but not the app's. */
export async function buildEmptyLegacyDb() {
  const request = indexedDB.open(LEGACY_DB_NAME, 1);
  request.onupgradeneeded = () => {
    /* deliberately creates nothing */
  };
  const db = await withTimeout(
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    }),
    "open(inventoryDB, 1) with no stores",
  );
  db.close();
}

/** Read the stored rows back, so a test can prove the reader did not touch them. */
export async function readLegacyRows() {
  const request = indexedDB.open(LEGACY_DB_NAME);
  const db = await withTimeout(
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    }),
    "open(inventoryDB) for readback",
  );
  try {
    if (!db.objectStoreNames.contains(LEGACY_STORE)) return [];
    const tx = db.transaction(LEGACY_STORE, "readonly");
    const read = tx.objectStore(LEGACY_STORE).getAll();
    return await withTimeout(
      new Promise((resolve, reject) => {
        read.onsuccess = () => resolve(read.result ?? []);
        read.onerror = () => reject(read.error ?? new Error("read failed"));
      }),
      "read inventoryDB rows",
    );
  } finally {
    db.close();
  }
}

/** Version of the stored database, or null when it does not exist. */
export async function legacyDbVersion() {
  const request = indexedDB.open(LEGACY_DB_NAME);
  const db = await withTimeout(
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    }),
    "open(inventoryDB) for version",
  );
  try {
    return db.version;
  } finally {
    db.close();
  }
}
