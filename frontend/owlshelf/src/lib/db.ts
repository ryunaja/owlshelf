/**
 * db.ts — the `owlshelf-db` schema, opened through Dexie.
 *
 * v1 is declared so a database created by this branch's first Dexie build
 * still opens; v2 adds the sync stores. Nothing moves rows between them, and
 * there is no data-migration task (2026-11-24): the deployed app's
 * `inventoryDB` is DISCLOSED, not migrated — see `legacyNotice.ts` — and
 * `owlshelf-db` v1 was never shipped.
 *
 * Compat behavior (plan §12.6): Dexie fires `blocked` while an older tab's
 * connection is still open, and this module surfaces that to the UI as a
 * reload banner (`subscribeDbBlocked`), never as a silent failure.
 */

import Dexie, { type Table } from "dexie";
import {
  V1_STORES,
  V2_STORES,
  META_KEYS,
  type Room,
  type RowOp,
  type OutboxEntry,
  type QuarantineEntry,
  type FileRow,
  type MetaRow,
  type SnapshotRow,
} from "./stores";
import { roomMetaKey } from "./roomMeta";

const DB_NAME = "owlshelf-db";
const DB_VERSION = 2;

export class OwlshelfDB extends Dexie {
  profiles!: Table<{ id: string }, string>;
  locations!: Table<{ id: string; profileId: string }, string>;
  items!: Table<{ id: string; locationId: string; profileId?: string }, string>;
  ops!: Table<RowOp, string>;
  outbox!: Table<OutboxEntry, string>;
  pending!: Table<{ roomId: string; deviceId: string; authorSeq: number }, [string, string, number]>;
  quarantine!: Table<QuarantineEntry, [string, string, number]>;
  files!: Table<FileRow, [string, string]>;
  meta!: Table<MetaRow, string>;
  snapshots!: Table<SnapshotRow, string>;

  /** The name is a parameter so the execution harness (plan §13) opens the
   *  SHIPPED schema — same class, same upgrade transaction — under an
   *  isolated database per test instead of a re-declared copy of the stores. */
  constructor(name: string = DB_NAME) {
    super(name);

    // v1 — this branch's first Dexie declaration. Declared so a database made
    // by it opens in place; its rows are not migrated anywhere, because it
    // never reached a user.
    this.version(1).stores(V1_STORES);

    // v2 — adds sync stores and indexes. The upgrade transaction moves no rows.
    this.version(2).stores(V2_STORES);
  }
}

export const db = new OwlshelfDB();

// ─── upgrade-blocking banner (plan §12.6) ─────────────────────────────────

type BlockedListener = () => void;
let dbBlocked = false;
const blockedListeners = new Set<BlockedListener>();

db.on("blocked", () => {
  // An old bundle's tab holds a v1 connection and cannot be told to
  // close-and-reload (that handler ships only with this version). Surface
  // it; the banner asks the user to close the other tabs.
  dbBlocked = true;
  blockedListeners.forEach((l) => l());
});

export function subscribeDbBlocked(listener: BlockedListener): () => void {
  blockedListeners.add(listener);
  if (dbBlocked) listener();
  return () => blockedListeners.delete(listener);
}

/** Stable getSnapshot for useSyncExternalStore(subscribeDbBlocked, isDbBlocked). */
export function isDbBlocked(): boolean {
  return dbBlocked;
}

// Versions of Dexie expose a "ready" Promise; blocked can also fire after
// open. A versionchange prompt for the FUTURE (v3) features the same way:
db.on("versionchange", () => {
  // Another tab upgraded the schema — reload promptly so this bundle's
  // old assumptions never run against a newer store set.
  if (typeof location !== "undefined" && typeof location.reload === "function") {
    location.reload();
  }
});

// ─── deviceId (plan §12.3) ───────────────────────────────────────────────

/** IN-FLIGHT only: an entry exists while a resolution is running and is
 *  dropped the moment it settles. The resolved value is never cached, because
 *  "what this page read earlier" is not evidence about what is in the database
 *  now — see the wipe note on `getDeviceIdIn`. */
const deviceIdInFlight = new WeakMap<OwlshelfDB, Promise<string>>();

/**
 * How this device's id was resolved, most recent first.
 *
 * The reason this exists: a browser session showed a fresh profile as a shelf
 * "shared with you by its owner", and the only evidence available was a
 * screenshot. Persistence, a double-mint race and a plain read failure all
 * produce that same picture, and guessing between them cost a day. Each
 * resolution now records its outcome, so the next occurrence names its own
 * cause in the dev panel instead of being reconstructed from memory.
 */
export interface DeviceIdStep {
  at: number;
  outcome: "existing" | "minted" | "adopted" | "error";
  /** Error name for , or a short note otherwise. */
  detail: string;
}

const deviceIdTrace: DeviceIdStep[] = [];
const TRACE_LIMIT = 8;

function traceIdentity(outcome: DeviceIdStep["outcome"], detail = ""): void {
  deviceIdTrace.unshift({ at: Date.now(), outcome, detail });
  if (deviceIdTrace.length > TRACE_LIMIT) deviceIdTrace.length = TRACE_LIMIT;
}

/** Read-only, newest first. In memory on purpose: a trace that needs a write
 *  is unavailable exactly when writes are what failed. */
export function deviceIdDiagnostics(): readonly DeviceIdStep[] {
  return deviceIdTrace;
}

/**
 * Transactional check-then-put creation. Two rules make it correct, and this
 * device's identity is the one thing in the app that cannot be recreated.
 *
 * **1. Answer with the STORED id.** Two contexts hold their own `OwlshelfDB`
 * over one IndexedDB: the tab and the worker (`createRoom`, `room-info`). When
 * both find no row and both mint, only one put wins — and the loser used to
 * return its own id anyway. The room and its epoch-1 anchor were then stamped
 * with the worker's id while
 * `meta.deviceId` held the tab's, so after a reload the owner's own shelf
 * rendered as "shared with you by its owner" with a Leave button.
 *
 * **2. Never cache the ANSWER, only the in-flight read.** Clearing site data
 * with the page open deletes the database underneath it: the tab keeps running,
 * the next write opens a fresh empty store, and a cached id from before the
 * wipe is a ghost — no row, no keypair, so the room created in that window is
 * owned by a device that does not exist. After the reload the store mints a new
 * id and that one profile reads as somebody else's. Re-reading a single meta row
 * per resolution is the whole cost of not lying about who this device is.
 *
 * No legacy localStorage key ever existed in a released bundle, so the "migrate
 * then delete the key" step is vacuous today and stays here only as a reminder
 * that post-release changes to this id ARE a migration.
 */
export function getDeviceIdIn(db: OwlshelfDB): Promise<string> {
  const running = deviceIdInFlight.get(db);
  if (running) return running;

  const promise = (async () => {
    const existing = await db.meta.get(META_KEYS.deviceId);
    const existingValue = existing?.value;
    if (typeof existingValue === "string") {
      traceIdentity("existing");
      return existingValue;
    }
    const value = crypto.randomUUID();
    let adopted: string = value;
    await db.transaction("rw", db.meta, async () => {
      const again = await db.meta.get(META_KEYS.deviceId);
      if (!again) await db.meta.put({ key: META_KEYS.deviceId, value });
      else if (typeof again.value === "string") adopted = again.value;
    });
    if (adopted === value) traceIdentity("minted");
    else traceIdentity("adopted", "another context stored one first");
    return adopted;
  })().finally(() => {
    deviceIdInFlight.delete(db);
  });

  deviceIdInFlight.set(db, promise);
  return promise;
}

/** The app-wide handle's id. A wrapper, not a second implementation. */
export function getDeviceId(): Promise<string> {
  return getDeviceIdIn(db);
}

// ─── meta helpers ─────────────────────────────────────────────────────────

// Instance-scoped implementations live in roomMeta.ts so the worker and the
// execution harness run the same code; these are the singleton-bound aliases
// the app already imports.
export async function getRoom(roomId: string): Promise<Room | undefined> {
  const row = await db.meta.get(roomMetaKey(roomId));
  return (row as unknown as Room) ?? undefined;
}

export async function putRoom(room: Room): Promise<void> {
  await db.meta.put({ key: roomMetaKey(room.roomId), ...room });
}

// ─── profile creation ─────────────────────────────────────────────────────
//
// Creation lives in `rooms.ts` (`createRoom`), because a room is only usable
// once it has a SIGNED ROSTER ANCHOR — and this module cannot mint one without
// pulling the whole control plane in. The function that used to live here built
// a room with no `ownerPub` and no anchor, which made every profile created
// through it unpairable: `mintJoinFragment` refuses a room with no anchor, and
// `rejoinRoom` has nothing to verify against (code-vs-plan §5.6).

// ─── open ──────────────────────────────────────────────────────────────────

let openPromise: Promise<void> | null = null;

/** Opens the db, once per success. Read paths in the facade await this so no
 *  view races the open; the promise resets on failure, which is what makes the
 *  picker's Retry button a real retry rather than a click that does nothing. */
export function ensureOpen(): Promise<void> {
  if (!openPromise) {
    openPromise = db
      .open()
      .then(() => undefined)
      .catch((e: unknown) => {
        openPromise = null;
        throw e;
      });
  }
  return openPromise;
}

/** Best-effort durability ask from a tab context (plan §12.15). The storage
 *  guarantees section of the sync plan treats refusal as honest, not fatal.
 *
 *  It returns the answer now. `persist()` is NOT a gate on IndexedDB — the app
 *  works with it refused, and worked before anyone thought to ask — but a
 *  refused origin is best-effort, so its shelf, keys and device id can be
 *  evicted under disk pressure. A refusal that is only a console line is a
 *  refusal nobody sees, and "was persistence on?" then becomes a guess during
 *  exactly the bug hunt where guessing is most expensive. */
export async function requestPersistentStorage(): Promise<boolean> {
  let storage: StorageManager | undefined;
  try {
    storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  } catch {
    return false;
  }
  if (!storage) return false;
  try {
    if ((await storage.persisted?.()) === true) return true;
    const granted = (await storage.persist?.()) === true;
    if (!granted) {
      console.info(
        "[owlshelf] storage is best-effort: this browser may delete this shelf " +
          "(and this device's id) when disk is tight. Persistent storage was not granted.",
      );
    }
    return granted;
  } catch {
    return false;
  }
}

export { DB_VERSION };
