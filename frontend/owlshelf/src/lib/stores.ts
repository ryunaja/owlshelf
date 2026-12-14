/**
 * stores.ts — the v2 schema of record.
 *
 * D5 (audit round 4): the plan REFERENCES this artifact; it never restates
 * the stores table. This file has been wrong in every audit round as a
 * markdown table — as code, the harness can execute it and the app runs it.
 *
 * v1 stores (profiles, locations, items) are declared UNCHANGED so Dexie can
 * open a database created by this branch's first Dexie build. v2 ADDS the sync
 * stores. Nothing moves rows in the upgrade transaction, and there is no
 * data-migration task: the legacy `inventoryDB` is disclosed, not migrated
 * (2026-11-24), and `owlshelf-db` v1 was never deployed.
 */

// ─── Sync stores ───────────────────────────────────────────────────────────

// Every store below exists for a named consumer (plan §6.1). No store or
// index without one.

/** ONE unique index serves dedup AND ordered author-range catch-up. */
export const OPS_STORE = "opId, &[roomId+deviceId+authorSeq], [roomId+table+rowId], roomId";

/** Plain `state` is load-bearing: without it the resume query throws
 *  SchemaError and the outbox never enumerates (review-2 P0-4, executed). */
export const OUTBOX_STORE = "opId, state, [roomId+state]";

/** The compound key IS the drain's lookup key. */
export const PENDING_STORE = "[roomId+deviceId+authorSeq]";

/** D1: a sequence slot spent but not adopted — bad-type, bad-seq, bad-stamp,
 *  cross-room, fork. The cursor advances over quarantined slots too. */
export const QUARANTINE_STORE = "[roomId+deviceId+authorSeq]";

/** Spec-gaps G2 (plan §6.1): compaction's store. Exactly ONE current snapshot
 *  per room (`put` replaces); the compaction path (step 7b) is its consumer. */
export const SNAPSHOTS_STORE = "roomId";

/** Room-scoped content addressing: two rooms never share a blob row.
 *  Dexie source-verified (_parseStoresSpec): the FIRST store spec is the
 *  primary key regardless of prefix — a compound PK here is valid. */
export const FILES_STORE = "[roomId+hash]";

/** One blob. `hash` is `sha256(bytes)` and is the row's identity, so a
 *  transfer that does not hash to its name is never written (§6.6). */
export interface FileRow {
  roomId: string;
  hash: string;
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  /** Denormalized for GC accounting; `bytes.byteLength` is authoritative. */
  size: number;
  createdAt: number;
}

/** deviceId, per-room metadata — the single-writer control state. */
export const META_STORE = "key";

/** Row tables gain two reducer-owned sync columns (winner, deletedAt).
 *  items also carries profileId, written at mint. These Dexie declarations
 *  only add indexes — the columns themselves are plain row fields. */
export const V2_STORES = {
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId, profileId",
  ops: OPS_STORE,
  outbox: OUTBOX_STORE,
  pending: PENDING_STORE,
  quarantine: QUARANTINE_STORE,
  snapshots: SNAPSHOTS_STORE,
  files: FILES_STORE,
  meta: META_STORE,
} as const;

/** The v1 schema exactly as the raw layer created it — never edited. */
export const V1_STORES = {
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId",
} as const;

/** Row tables the reducer may ever touch — a RUNTIME allowlist, never used
 *  to pick a store without a check (plan §6.4). */
export const ROW_TABLES = ["profiles", "locations", "items"] as const;
export type RowTable = (typeof ROW_TABLES)[number];

// ─── Row sync columns (reducer-owned; stripped at the facade boundary) ─────
export interface SyncColumns {
  /** Total-order key of the winning op: "hlcTs:hlcCounter:typeRank:deviceId:opId". */
  winner?: string;
  /** Tombstone. A row is visible iff deletedAt === null (STRICT null check —
   *  `deletedAt: 0` once rendered live under a falsy check, review-2 P2-1). */
  deletedAt?: number | null;
}

// ─── Op shape (plan §6.1) ─────────────────────────────────────────────────

export type OpType = "put" | "delete" | "resolve";

export interface RowOp {
  opId: string;
  roomId: string;
  deviceId: string;
  /** Positive, CONTIGUOUS per (roomId, deviceId); allocated inside the mint
   *  transaction. */
  authorSeq: number;
  hlcTs: number;
  hlcCounter: number;
  type: OpType;
  table: RowTable;
  rowId: string;
  payload?: unknown;
}

export interface OutboxEntry {
  opId: string;
  roomId: string;
  /** Carried so the derived-ack rule can map an entry to a peer cursor
   *  (audit-2 N8). */
  deviceId: string;
  authorSeq: number;
  state: "pending" | "acked" | "dead";
  attempts: number;
  createdAt: number;
}

export interface QuarantineEntry {
  roomId: string;
  deviceId: string;
  authorSeq: number;
  opId: string | null;
  reason: "bad-type" | "bad-seq" | "bad-stamp" | "cross-room" | "fork";
  receivedAt: number;
  /** Fork only: the slot holds TWO different opIds, and the store's compound
   *  primary key allows one record per slot — so both are named here rather
   *  than silently keeping one (plan §6.4: "quarantine BOTH ops"). */
  opIds?: string[];
}

/** meta rows are heterogeneous (deviceId, rooms, prefs): `key` is the only
 *  invariant. */
export interface MetaRow {
  key: string;
  [k: string]: unknown;
}

/** One current snapshot per room (plan §15.2): a serialized blob row the
 *  compaction path (step 7) writes and catch-up serves as ONE sealed blob.
 *  A pure function of the log prefix it covers, so compaction is
 *  idempotent and crash-safe. The exact payload fields are step 7's to
 *  define; the store and the one-per-room invariant land now so the v2
 *  schema does not need a second version bump. */
export interface SnapshotRow {
  roomId: string;
  createdAt: number;
  cutoffs: Record<string, number>;
  rows: unknown;
  tombstones: unknown;
  rosterChain: unknown;
  highWater: Record<string, number>;
  mediaRefs: string[];
  digest: string;
}

// ─── Room metadata (plan §6.1 step 2) ──────────────────────────────────────

/** The four roles a roster member can hold (2026-11-25, roster v2).
 *
 *  `owner` is the pinned trust root; `manager` may admit and remove members but
 *  never re-keys or moves the relay; `writer` and `reader` are the everyday
 *  roles. `reader` is ADVISORY until row ops carry signatures (§5.11): a reader
 *  today can still write, because the reducer cannot prove who authored a row.
 *  Saying that in the UI is the honest state, and roles become enforcement when
 *  authorship does. */
export const ROSTER_ROLES = ["owner", "manager", "writer", "reader"] as const;
export type RosterRole = (typeof ROSTER_ROLES)[number];

/**
 * A member, as the signed epoch carries it.
 *
 * `pub` is REQUIRED (roster v2): every member has a key, which is what makes
 * roles, named recovery devices and a signed admission checkable at all. There
 * is no compatibility encoding — `feat/sync-core` never shipped a room, and the
 * standing rule is that only user DATA is owed a migration. A room minted by
 * this build has keys from epoch 1.
 *
 * `recovery` is a FLAG, not a fifth role: a recovery device is still a writer or
 * reader for everyday purposes, and the flag grants exactly one extra authority
 * — the in-room restore control op (`mayAuthorizeReset`). It does not admit,
 * revoke, rotate or rehome.
 */
export interface RosterMember {
  deviceId: string;
  /** base64url raw Ed25519 public key, 32 bytes. */
  pub: string;
  role: RosterRole;
  addedAt: number;
  recovery?: boolean;
  /**
   * A human name for the device, inside the SIGNED roster (§5.10).
   *
   * Synced rather than local on purpose: "Renako's iPhone" means the same thing
   * on every device, and an owner renaming a device is a statement the others
   * can verify rather than a private note. Optional because an epoch minted
   * before names existed is still a valid epoch; the UI falls back to a short
   * device id. A name grants nothing — it is a label inside a signed list, and
   * `authorizeEpochChange` is what decides who may change it.
   */
  name?: string;
}

export interface Room {
  roomId: string;
  /** Profiles are room-keyed: profile.id === roomId (plan §6.7). */
  profileId: string;
  relayUrl: string | null;
  keyGen: number;
  /** Fresh 256-bit room key, base64url — the room is COMPLETE and pairable
   *  from creation onward (audit-2 N3). Never leaves the device except in
   *  person (QR / export, step 6+). */
  roomKey: string;
  roster: RosterMember[];
  cursorIn: Record<string, number>;
  /** Outbound adoption evidence (§6.6 ack rule): `peerCursors[peer][author]`
   *  is the highest contiguous seq that PEER has adopted from AUTHOR. This is
   *  the mirror of `cursorIn`, which is what WE have adopted — conflating the
   *  two is how a device acks its own ops to itself and never re-sends. */
  peerCursors?: Record<string, Record<string, number>>;
  /** `lastSeen[peerDeviceId]` — when we last had AUTHENTICATED contact. Drives
   *  the ACK_GRACE escape hatch (audit-4 D2/R4-P1-1: one member absent for a
   *  week left 12,000 of 12,000 entries unacked and every resume re-sent
   *  7.2 MB, growing without bound). */
  lastSeen?: Record<string, number>;
  nextAuthorSeq: number;
  /** PER-ROOM clock (plan §15.8): a global `clock` row would serialize every
   *  room's mints on one meta record, and the mint transaction loads the room
   *  anyway (§6.2–§6.3). Baseline ops stamp it at promote. */
  clock: { ts: number; counter: number };
  /** Set when a same-seq/different-opId fork is detected (§6.4/R4-P0-3).
   *  Surfaces in sync status as `attention` (§15.14). */
  forked?: boolean;
  /**
   * The last signed BASELINE RESET this room accepted (7a's in-room restore).
   *
   * A restore replaces the shelf with a backup's row set: every archived row is
   * re-minted as a fresh `put`, and a live row the archive does not contain gets
   * an explicit tombstone. It is a high-water mark, not a time machine — the
   * fresh HLCs beat everything older, so peers converge onto the restore point
   * with no rewind primitive. This record is the AUTHORISATION for that: who
   * signed it, under which roster epoch, from which archive (`sourceRoomId` +
   * `digest`), and the backup's own date (`at`).
   *
   * Every field but `sig` also names something a re-serving peer needs, and the
   * signature is here for the same reason: control ops are not in the op log
   * (§5.6), so the ONE device that happened to be online when the reset was
   * broadcast used to be the only one that could ever pass it on. Keeping the
   * signature lets any device that accepted the reset answer a peer's
   * `reset-request` with an op that verifies on arrival (`sync.ts`), which is
   * how the roster head already heals itself.
   */
  reset?: {
    /** `manifest.createdAt` — the date the backup was taken. */
    at: number;
    signer: string;
    /** The roster epoch the signer was a member of when it signed. */
    epoch: number;
    /** The archive's room id: which shelf this baseline came from. */
    sourceRoomId: string;
    /** The archive's rows-section digest: WHICH rows, exactly. */
    digest: string;
    /** The signer's Ed25519 signature over `controlSignatureInput("reset", …)`.
     *  Stored so a device that was offline can be told by ANY peer that was not,
     *  not only by the device that ran the restore. */
    sig: string;
  };
  // ── The signed roster (plan §6.7, step 6) ───────────────────────────────
  //
  // `roster` above is the DERIVED current membership — the head of the chain,
  // kept because `decideAck` and the profile list read it. These four are the
  // trust root. An absent `ownerPub` means a room created before step 6: it is
  // still usable, but no epoch can be verified, so it cannot be re-paired until
  // it is re-keyed. That is the honest state, not a silent downgrade.
  /** base64url raw Ed25519 public key of the room's OWNER, pinned from the QR
   *  (or minted locally at create). Every roster epoch verifies against it. */
  ownerPub?: string;
  /** Immutable epoch-1 anchor, signed by the owner. Travels in the QR; never
   *  rewritten, which is what makes it a pin rather than a cache. `signer` is
   *  always the owner here — the QR does not carry it, `pairing.ts` derives it
   *  from the anchor's single owner row. */
  rosterAnchor?: { epoch: number; signer: string; members: RosterMember[]; sig: string };
  /** Highest epoch this device has adopted. `undefined` on a pre-step-6 room. */
  rosterEpoch?: number;
  /** Every epoch seen, sorted by epoch, holes allowed (a late joiner never saw
   *  the early ones). §8.2's snapshot carries this so a post-compaction joiner
   *  can still walk the chain from its pinned anchor. `signer` is recorded
   *  because a manager may sign an epoch (§5.10): re-broadcasting a head needs
   *  the id whose signature input produced it, and guessing the owner is wrong. */
  rosterChain?: Array<{ epoch: number; signer: string; members: RosterMember[]; sig: string }>;
  /** Set when a signed `rotate-key` control op says this room moved to a NEW
   *  generation (§6.7 step 3, audit-4 D4/R4-P1-5). The device STOPS minting
   *  and surfaces "re-pair with the owner" — minting into a room nobody will
   *  read strands edits with no diagnostic. */
  rotationPending?: number;
  /** A signed `rehome` op that has been verified but not yet accepted. §6.7
   *  makes repointing a relay a TRUST PROMPT: the owner can aim every member
   *  at a host it controls, so the URL moves only when the user says so. */
  pendingRelayUrl?: string;
  createdAt: number;
  /**
   * The device id that CREATED this room here — set by `createRoom`, and never
   * by `joinRoom` (a joiner has no such claim).
   *
   * It exists for one state: a store whose identity was cleared while the page
   * kept running. The room is then owned by an id nobody holds, this device's
   * new id is not on the roster, and the owner key is gone — permanently
   * unmanageable (`docs/archive/owlshelf-ownership-succession.md` §4.7). Without this field
   * that state is indistinguishable from "I just joined and the owner has not
   * admitted me yet", so the app would either lie ("shared with you by its
   * owner") or cry wolf at every join. Absent on rooms created before it, and on
   * every joined room, which is the honest default: unknown, so say nothing.
   */
  createdBy?: string;
  /** Set when this room was loaded from a backup (`backupImport.ts`).
   *
   *  Provenance, never authority: the ids and the owner key here belong to the
   *  room the data CAME FROM, which the restored copy does not claim and cannot
   *  reach. It exists so the UI can say "this came from Dana's shelf" — and so
   *  a future restore can tell a re-rooted room from a joined one. */
  importedFrom?: RoomImport;
}

export interface RoomImport {
  kind: "backup";
  sourceRoomId: string;
  sourceKeyGen: number;
  archiveCreatedAt: number;
  importedAt: number;
  ownerPub: string | null;
  ownerDeviceId: string | null;
}

// ─── Meta keys ─────────────────────────────────────────────────────────────

export const META_KEYS = {
  deviceId: "deviceId",
  /** `{ key, name }` — this device's own name, used when it is stamped into a
   *  roster (create, join, claim) and as the default when renaming itself. */
  deviceName: "deviceName",
  /** §15.8: `{ pub, priv }` — the per-device Ed25519 signing keypair
   *  (control-op signatures, §6.7). Exportable by necessity: WebCrypto keys
   *  are not persistable, and a `SharedWorker` dies with the last tab. */
  deviceKeys: "deviceKeys",
  roomPrefix: "room:",
} as const;
