/**
 * control.ts — signed room-control ops (plan §6.4, §6.7, §5.10). WORKER ONLY.
 *
 * The closed union is THREE kinds. Nothing else may change a room's trust
 * state, which is what makes the shape check a real gate rather than a
 * formality: `applyControlOp` accepts only these, verifies the signature against
 * the key the roster names for the signer, and applies exactly one transition.
 * A `put` cannot roster a device; a control op cannot write a row.
 *
 * ── Who may sign what (roster v2, §5.10) ─────────────────────────────────
 *
 *   rotate-key, rehome      owner only. Neither can be delegated, because both
 *                           move the room's security boundary: a rotation
 *                           decides who still has access, and a rehome decides
 *                           who gets to see the traffic.
 *   roster-epoch            owner, or a manager within `authorizeEpochChange`'s
 *                           delta rules: a manager may add a writer/reader and
 *                           remove a writer/reader, and nothing else. It may not
 *                           touch the owner row, another manager, anybody's
 *                           `pub`, or anybody's `recovery` flag — each of those
 *                           is an authority the owner never delegated.
 *
 * A manager's removal is roster-only, and that limit is not a bug to work
 * around later: rotating the key is what removes access, and a manager cannot
 * rotate. So a manager-signed removal takes the device off the list while its
 * copy of the room key keeps working. The UI states that; here the consequence
 * is that `removeMember` in rooms.ts writes no notice and bumps no `keyGen`.
 *
 * ── Why a separate path from the row reducer ─────────────────────────────
 *
 * §6.4: control ops "have no `table`, so admission step 1 would reject them
 * all". The row path's first check is the table allowlist; a control op must be
 * admitted by its closed kind union and its signature instead. Neither handler
 * accepts the other's shape, so there is no shape through which a row op can
 * acquire control authority.
 *
 * ── What is NOT here yet ─────────────────────────────────────────────────
 *
 * Control ops are minted, verified, and applied, and the caller broadcasts them
 * over the `control` envelope — but they are not yet entries in the `ops` log,
 * so a peer that is OFFLINE at rotation time does not receive the notice from
 * catch-up on its next connect. That is the remaining half of audit-4
 * D4/R4-P1-5 and it needs the log to carry a second op shape; see
 * `docs/archive/owlshelf-code-vs-plan.md` §5.6 before changing it.
 */

import type { OwlshelfDB } from "./db";
import { controlSignatureInput } from "./canonical";
import { sign, verify, type DeviceKeys } from "./keys";
import {
  adoptEpoch,
  canManage,
  checkMembers,
  mayAuthorizeReset,
  memberOf,
  sortMembers,
  type EpochReject,
} from "./roster";
import { readRoom, writeRoom } from "./roomMeta";
import type { Room, RosterMember } from "./stores";
import { normalizeDeviceName } from "./deviceName";

export type ControlOp =
  | {
      kind: "roster-epoch";
      roomId: string;
      signer: string;
      epoch: number;
      members: RosterMember[];
      sig: string;
    }
  | { kind: "rotate-key"; roomId: string; signer: string; keyGen: number; sig: string }
  | { kind: "rehome"; roomId: string; signer: string; relayUrl: string; sig: string }
  | ResetControlOp;

/** The `reset` variant on its own: the restore returns one, and so does
 *  `resetRecordOp`, and a caller that needs `baselineAt` should not have to
 *  narrow a four-way union to read it. */
export interface ResetControlOp {
  kind: "reset";
  roomId: string;
  signer: string;
  epoch: number;
  sourceRoomId: string;
  baselineAt: number;
  digest: string;
  sig: string;
}

export type ControlReject =
  | "bad-shape"         // not an object, wrong kind, missing/extra fields
  | "bad-member"        // roster-epoch: a member with no key, a bad role, a duplicate id
  | "wrong-room"        // the op names a different room — a relay cannot make this happen, a bug or an attack can
  | "not-the-owner"     // rotate-key/rehome, or a non-member signer
  | "not-authorized"    // a writer/reader signed, or a manager stepped outside its delta rules
  | "owner-changed"     // roster-epoch: a different device named as owner
  | "owner-key-mismatch" // roster-epoch: the owner row carries a key that is not the pinned one
  | "stale"             // epoch or keyGen does not move forward
  | "unknown-anchor";   // the room has no pinned owner key

export type ControlResult =
  | { ok: true; applied: ControlOp["kind"] }
  | { ok: false; reason: ControlReject };

// ─── Shape validation ──────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200;
}

/**
 * Read a control op from an untrusted body.
 *
 * Every field is checked, and unknown fields are DROPPED rather than copied
 * through: an op object is what gets re-broadcast, and passing an unvetted
 * field along is how a "verified" relay becomes an injection point.
 */
export function readControlOp(value: unknown): ControlOp | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (
    kind !== "roster-epoch" &&
    kind !== "rotate-key" &&
    kind !== "rehome" &&
    kind !== "reset"
  ) {
    return null;
  }
  if (!isDeviceId(value.roomId) || !isDeviceId(value.signer)) return null;
  if (typeof value.sig !== "string" || value.sig === "") return null;

  if (kind === "rotate-key") {
    if (!Number.isInteger(value.keyGen) || (value.keyGen as number) < 1) return null;
    return {
      kind,
      roomId: value.roomId,
      signer: value.signer,
      keyGen: value.keyGen as number,
      sig: value.sig,
    };
  }

  if (kind === "rehome") {
    if (typeof value.relayUrl !== "string" || !/^wss?:\/\/\S+$/.test(value.relayUrl)) return null;
    return {
      kind,
      roomId: value.roomId,
      signer: value.signer,
      relayUrl: value.relayUrl,
      sig: value.sig,
    };
  }

  if (kind === "reset") {
    if (!Number.isInteger(value.epoch) || (value.epoch as number) < 1) return null;
    if (!isDeviceId(value.sourceRoomId)) return null;
    if (!Number.isInteger(value.baselineAt) || (value.baselineAt as number) < 0) return null;
    if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) return null;
    return {
      kind,
      roomId: value.roomId,
      signer: value.signer,
      epoch: value.epoch as number,
      sourceRoomId: value.sourceRoomId,
      baselineAt: value.baselineAt as number,
      digest: value.digest,
      sig: value.sig,
    };
  }

  if (!Number.isInteger(value.epoch) || (value.epoch as number) < 1) return null;
  if (!Array.isArray(value.members) || value.members.length === 0) return null;
  const members: RosterMember[] = [];
  for (const item of value.members) {
    if (!isRecord(item)) return null;
    if (!isDeviceId(item.deviceId)) return null;
    if (typeof item.pub !== "string") return null;
    if (item.role !== "owner" && item.role !== "manager" && item.role !== "writer" && item.role !== "reader") {
      return null;
    }
    if (!Number.isInteger(item.addedAt) || (item.addedAt as number) < 0) return null;
    if (item.recovery !== undefined && typeof item.recovery !== "boolean") return null;
    // The name is SIGNED content: dropping a bad one would silently change the
    // bytes a peer verifies, so a malformed name rejects the op instead.
    const name = item.name === undefined ? null : normalizeDeviceName(item.name);
    if (item.name !== undefined && name === null) return null;
    const member: RosterMember = {
      deviceId: item.deviceId,
      pub: item.pub,
      role: item.role,
      addedAt: item.addedAt as number,
    };
    // Only carried when true, so two devices that build the same epoch build
    // the same bytes: `recovery: false` and an absent field sign differently.
    if (item.recovery === true) member.recovery = true;
    if (name !== null) member.name = name;
    members.push(member);
  }
  // `checkMembers` is the single structural gate, shared with the mint and the
  // adopt paths: a list this accepts can never be one `mintEpoch` refuses.
  if (checkMembers(members) !== null) return null;

  return {
    kind,
    roomId: value.roomId,
    signer: value.signer,
    epoch: value.epoch as number,
    members: sortMembers(members),
    sig: value.sig,
  };
}

// ─── Mint ──────────────────────────────────────────────────────────────────

/** The owner's deviceId, from the pinned anchor — never from `room.roster`,
 *  which is derived and therefore not an authority. */
function anchorOwner(room: Room): RosterMember | null {
  const anchor = room.rosterAnchor;
  if (!anchor) return null;
  const owners = anchor.members.filter((member) => member.role === "owner");
  return owners.length === 1 ? owners[0] : null;
}

/**
 * True when this device may sign the room's non-delegable control ops
 * (`rotate-key`, `rehome`) and may hand out any authority at all.
 *
 * Both halves are required: the anchor names this device as owner AND the pinned
 * key is this device's key. Checking only the first would let a device that
 * copied an anchor claim ownership with a key it does not hold.
 */
export function canMintControl(room: Room, keys: DeviceKeys, deviceId: string): boolean {
  const owner = anchorOwner(room);
  if (owner === null) return false;
  return owner.deviceId === deviceId && room.ownerPub === keys.pub;
}

/**
 * True when this device may sign a `roster-epoch`.
 *
 * Wider than `canMintControl` by exactly one role: a manager. The key it signs
 * with must be the key the CURRENT roster records for it, which is why the check
 * looks in `room.roster` rather than at the anchor — the anchor only knows the
 * owner.
 */
export function canMintRoster(room: Room, keys: DeviceKeys, deviceId: string): boolean {
  const member = memberOf(room, deviceId);
  if (member === null || member.pub !== keys.pub) return false;
  if (member.role === "owner") return room.ownerPub === keys.pub;
  return member.role === "manager";
}

/**
 * The delta rules a manager-signed epoch must satisfy. Pure, so the mint path
 * and the apply path cannot disagree about them.
 *
 * The owner is exempt by design: §6.7 gives it the whole authority, and
 * inventing restrictions it could hit would mean the owner could lock itself out
 * of its own room. Everyone else is bounded here:
 *
 *  - the owner row is untouched (id, key, `addedAt`, `recovery`);
 *  - no existing member's `pub` changes — a roster is not a key directory, and
 *    swapping a key is how "admit" would become "impersonate";
 *  - no member's `recovery` flag changes — the flag is an authority;
 *  - no role change may involve `owner` or `manager` in either direction, so no
 *    promotion, no demotion, and no removal of a manager;
 *  - a new member must be a plain `writer` or `reader` with no recovery flag;
 *  - a removed member must be a writer or a reader.
 */
export function authorizeEpochChange(
  room: Room,
  members: readonly RosterMember[],
  signerDeviceId: string,
): ControlReject | null {
  const signer = memberOf(room, signerDeviceId);
  if (signer === null) return "not-the-owner";

  // The OWNER row is immutable except for its name, whoever signs. Handing the
  // shelf to another device is succession (§5.10), not a role edit: it changes
  // whose key the whole chain is anchored to, and a typo in a dropdown must not
  // be able to do it. `checkMembers` only requires "exactly one owner", which
  // would happily accept the transfer.
  const anchoredOwner = room.roster.find((member) => member.role === "owner") ?? null;
  const proposedOwner = members.find((member) => member.role === "owner") ?? null;
  if (anchoredOwner === null || proposedOwner === null) return "not-authorized";
  if (
    proposedOwner.deviceId !== anchoredOwner.deviceId ||
    proposedOwner.pub !== anchoredOwner.pub ||
    proposedOwner.addedAt !== anchoredOwner.addedAt
  ) {
    return "owner-changed";
  }
  if ((proposedOwner.recovery === true) !== (anchoredOwner.recovery === true)) {
    return "not-authorized";
  }

  if (signer.role === "owner") return null;
  if (signer.role !== "manager") return "not-authorized";

  const shape = checkMembers(members);
  if (shape !== null) return shape === "bad-member" ? "bad-member" : "not-authorized";

  const current = new Map(room.roster.map((member) => [member.deviceId, member]));
  const next = new Map(members.map((member) => [member.deviceId, member]));

  const owner = room.roster.find((member) => member.role === "owner");
  const nextOwner = members.find((member) => member.role === "owner");
  if (!owner || !nextOwner) return "not-authorized";
  if (nextOwner.deviceId !== owner.deviceId) return "owner-changed";
  if (nextOwner.pub !== owner.pub) return "owner-key-mismatch";
  if (nextOwner.addedAt !== owner.addedAt) return "not-authorized";
  if ((nextOwner.recovery === true) !== (owner.recovery === true)) return "not-authorized";

  for (const [id, member] of next) {
    const before = current.get(id);
    if (!before) {
      if (member.role !== "writer" && member.role !== "reader") return "not-authorized";
      if (member.recovery === true) return "not-authorized";
      continue;
    }
    if (before.pub !== member.pub) return "not-authorized";
    if ((before.recovery === true) !== (member.recovery === true)) return "not-authorized";
    if (before.role !== member.role && (before.role === "manager" || member.role === "manager")) {
      return "not-authorized";
    }
    // A manager may rename the devices it can already remove — the writer and
    // reader rows — but not the owner (the owner's name is the owner's own
    // statement) and not another manager.
    if (before.name !== member.name && (before.role === "owner" || before.role === "manager")) {
      return "not-authorized";
    }
  }

  for (const [id, before] of current) {
    if (next.has(id)) continue;
    // A recovery flag is an authority, not a label: taking the only device that
    // can authorise a restore off the list is the owner's decision.
    if (before.role === "owner" || before.role === "manager") return "not-authorized";
    if (before.recovery === true) return "not-authorized";
  }

  return null;
}

/** Build and sign one `roster-epoch` op. Throws when the caller may not sign it:
 *  an unauthorized epoch is a bug, not a refusal. */
export async function mintRosterEpoch(
  room: Room,
  keys: DeviceKeys,
  deviceId: string,
  members: readonly RosterMember[],
): Promise<ControlOp> {
  if (!canMintRoster(room, keys, deviceId)) {
    throw new Error("mintRosterEpoch: this device is not the room's owner or a manager");
  }
  const sorted = sortMembers(members);
  const denial = authorizeEpochChange(room, sorted, deviceId);
  if (denial !== null) {
    throw new Error(`mintRosterEpoch: ${denial}`);
  }
  const epoch = (room.rosterEpoch ?? 1) + 1;
  const input = controlSignatureInput("roster-epoch", room.roomId, deviceId, { epoch, members: sorted });
  return {
    kind: "roster-epoch",
    roomId: room.roomId,
    signer: deviceId,
    epoch,
    members: sorted,
    sig: await sign(keys.priv, input),
  };
}

/** The body a reset authorises: which archive, from when, and its exact rows. */
export interface ResetBody {
  sourceRoomId: string;
  baselineAt: number;
  digest: string;
}

/**
 * Build and sign one `reset` op — the in-room restore's authorisation (§5.7).
 *
 * Throws when the caller may not sign, like every other minter: an unauthorised
 * reset is a bug, not a refusal. Whether the caller MAY is `mayAuthorizeReset`
 * (owner, or a `recovery` device), which is the same predicate the verifier
 * runs — one rule, two call sites, no drift.
 */
export async function mintReset(
  room: Room,
  keys: DeviceKeys,
  deviceId: string,
  body: ResetBody,
): Promise<ControlOp> {
  if (!mayAuthorizeReset(room, deviceId)) {
    throw new Error("mintReset: this device may not authorise a restore");
  }
  const signer = memberOf(room, deviceId);
  if (signer === null || signer.pub !== keys.pub) {
    // Holding the room key is not holding the signing key: a store that was
    // wiped and re-identified holds an id whose roster row names a key it no
    // longer has.
    throw new Error("mintReset: this store does not hold the key its roster row names");
  }
  return {
    kind: "reset",
    roomId: room.roomId,
    signer: deviceId,
    epoch: room.rosterEpoch ?? 1,
    sourceRoomId: body.sourceRoomId,
    baselineAt: body.baselineAt,
    digest: body.digest,
    sig: await sign(
      keys.priv,
      controlSignatureInput("reset", room.roomId, deviceId, {
        epoch: room.rosterEpoch ?? 1,
        sourceRoomId: body.sourceRoomId,
        baselineAt: body.baselineAt,
        digest: body.digest,
      }),
    ),
  };
}

/** Build and sign one `rotate-key` op. Carries the generation ONLY. */
export async function mintRotateKey(
  room: Room,
  keys: DeviceKeys,
  deviceId: string,
  keyGen: number,
): Promise<ControlOp> {
  if (!canMintControl(room, keys, deviceId)) {
    throw new Error("mintRotateKey: this device is not the room's owner");
  }
  if (!Number.isInteger(keyGen) || keyGen <= room.keyGen) {
    throw new Error("mintRotateKey: the generation must move forward");
  }
  const input = controlSignatureInput("rotate-key", room.roomId, deviceId, { keyGen });
  return { kind: "rotate-key", roomId: room.roomId, signer: deviceId, keyGen, sig: await sign(keys.priv, input) };
}

/** Build and sign one `rehome` op. */
export async function mintRehome(
  room: Room,
  keys: DeviceKeys,
  deviceId: string,
  relayUrl: string,
): Promise<ControlOp> {
  if (!canMintControl(room, keys, deviceId)) {
    throw new Error("mintRehome: this device is not the room's owner");
  }
  if (!/^wss?:\/\/\S+$/.test(relayUrl)) {
    throw new Error("mintRehome: that is not a relay URL");
  }
  const input = controlSignatureInput("rehome", room.roomId, deviceId, { relayUrl });
  return { kind: "rehome", roomId: room.roomId, signer: deviceId, relayUrl, sig: await sign(keys.priv, input) };
}

// ─── Apply ─────────────────────────────────────────────────────────────────

/** The reject an epoch's structural failure becomes on the control path. */
function epochReject(reason: EpochReject): ControlReject {
  switch (reason) {
    case "stale-epoch":
      return "stale";
    case "bad-member":
      return "bad-member";
    case "owner-changed":
      return "owner-changed";
    case "owner-key-mismatch":
      return "owner-key-mismatch";
    case "unknown-anchor":
      return "unknown-anchor";
    case "bad-sig":
    case "no-owner":
      return "not-authorized";
  }
}

async function verifyOp(room: Room, op: ControlOp): Promise<ControlReject | null> {
  if (!room.ownerPub) return "unknown-anchor";
  const owner = anchorOwner(room);
  if (owner === null) return "unknown-anchor";

  // The key to check against comes from the SIGNER'S ROLE, and the role comes
  // from the current roster — which is itself a signed, adopted epoch. A member
  // the roster does not name has no key to check, and that is a refusal, not a
  // lookup failure: the room key alone is not authority over the roster.
  let pub: string;
  let denial: ControlReject;
  if (op.signer === owner.deviceId) {
    pub = room.ownerPub;
    denial = "not-the-owner";
  } else if (op.kind === "roster-epoch" && canManage(room, op.signer)) {
    pub = memberOf(room, op.signer)!.pub;
    denial = "not-authorized";
  } else if (op.kind === "reset" && mayAuthorizeReset(room, op.signer)) {
    // A RESET is the one control op a non-owner may sign, because the room can
    // designate exactly that authority while the owner is still here (§5.7): a
    // `recovery` device. Its key comes from the signed roster, so the check is
    // "the roster says this device may, and this device holds the key it was
    // given" — no new trust root, and no owner signature required to use the
    // thing the owner set up for exactly this moment.
    pub = memberOf(room, op.signer)!.pub;
    denial = "not-authorized";
  } else {
    return op.kind === "roster-epoch" ? "not-authorized" : "not-the-owner";
  }

  // The body is derived from the op, never passed alongside it: a caller that
  // could hand over the op and its body separately could verify one shape and
  // apply another.
  let input: Uint8Array<ArrayBuffer>;
  try {
    input =
      op.kind === "roster-epoch"
        ? controlSignatureInput("roster-epoch", room.roomId, op.signer, {
            epoch: op.epoch,
            members: op.members,
          })
        : op.kind === "rotate-key"
          ? controlSignatureInput("rotate-key", room.roomId, op.signer, { keyGen: op.keyGen })
          : op.kind === "rehome"
            ? controlSignatureInput("rehome", room.roomId, op.signer, { relayUrl: op.relayUrl })
            : controlSignatureInput("reset", room.roomId, op.signer, {
                epoch: op.epoch,
                sourceRoomId: op.sourceRoomId,
                baselineAt: op.baselineAt,
                digest: op.digest,
              });
  } catch {
    return "bad-shape";
  }
  return (await verify(pub, input, op.sig)) ? null : denial;
}

/**
 * Rebuild the signed op a `Room.reset` record came from, or `null` when the
 * record is incomplete.
 *
 * This exists because control ops are not in the op log (§5.6): the op travels
 * once, on the `control` envelope, so a device that was offline when a restore
 * happened could never learn about it — even though the DATA converges, the
 * authorisation never would. Keeping the signature on the record turns the
 * record back into a re-servable op, so any peer that accepted the reset can
 * answer another peer's `reset-request` and the receiver re-verifies the
 * signature it was given (`applyControlOp`), not the sender's word.
 */
export function resetRecordOp(room: Room): ResetControlOp | null {
  const reset = room.reset;
  if (reset === undefined) return null;
  if (typeof reset.sig !== "string" || reset.sig === "") return null;
  if (!Number.isInteger(reset.epoch) || reset.epoch < 1) return null;
  return {
    kind: "reset",
    roomId: room.roomId,
    signer: reset.signer,
    epoch: reset.epoch,
    sourceRoomId: reset.sourceRoomId,
    baselineAt: reset.at,
    digest: reset.digest,
    sig: reset.sig,
  };
}

/**
 * Check one control op against the CURRENT room, without applying it.
 *
 * The restore needs this separated: it must know the reset will be accepted
 * before it opens the transaction that rewrites every row, because a refusal
 * discovered halfway through would leave a shelf that claims a new baseline and
 * does not have one.
 */
export async function verifyControlOp(
  db: OwlshelfDB,
  roomId: string,
  op: ControlOp,
): Promise<ControlReject | null> {
  if (op.roomId !== roomId) return "wrong-room";
  const pinned = await readRoom(db, roomId);
  if (!pinned) return "wrong-room";
  return verifyOp(pinned, op);
}

/**
 * Verify and apply one control op.
 *
 * ── Why verification is OUTSIDE the transaction ──────────────────────────
 *
 * `verify` calls `crypto.subtle.verify`, whose promise is not backed by an
 * IndexedDB request. Awaiting one of those inside a Dexie transaction lets the
 * transaction auto-commit — Dexie's "Transaction committed too early" — because
 * IndexedDB commits when the microtask queue drains without a new request on
 * the transaction. Execution found this: three refusal tests and both rotation
 * paths failed with exactly that error before the split.
 *
 * Splitting is also the more honest shape. Every input to verification is
 * immutable for the life of a room: the roomId, the pinned `ownerPub`, the
 * anchor's owner deviceId, and the op's own bytes. Nothing that could make a
 * passed check wrong can change afterwards. What CAN move is staleness, and
 * that is re-read inside the transaction below, so two epochs arriving at once
 * cannot both win.
 *
 * ── Where the delta rules run ────────────────────────────────────────────
 *
 * Inside the transaction, against the roster as it is AT THAT MOMENT. Checking
 * them outside would let two manager-signed epochs each pass against the roster
 * they were minted for, and the second one to land would apply on top of a
 * roster it was never checked against.
 */
export async function applyControlOp(
  db: OwlshelfDB,
  roomId: string,
  op: ControlOp,
): Promise<ControlResult> {
  const rejection = await verifyControlOp(db, roomId, op);
  if (rejection !== null) return { ok: false, reason: rejection };

  return db.transaction("rw", db.meta, async (): Promise<ControlResult> => {
    const room = await readRoom(db, roomId);
    if (!room) return { ok: false, reason: "wrong-room" };
    const denial = await applyVerifiedControlOp(db, room, op);
    return denial === null ? { ok: true, applied: op.kind } : { ok: false, reason: denial };
  });
}

/**
 * The half of `applyControlOp` that needs no `crypto.subtle`.
 *
 * Split out for the restore (7a), which has to record the reset op and write the
 * baseline ROWS in ONE transaction. Awaiting a signature check inside an open
 * Dexie transaction auto-commits it (the note above), so verification has to
 * finish before the transaction opens; this is what runs inside it.
 *
 * The caller owns the transaction, and `verifyControlOp` is the caller's proof
 * that the signature half is done.
 */
export async function applyVerifiedControlOp(
  db: OwlshelfDB,
  room: Room,
  op: ControlOp,
): Promise<ControlReject | null> {
  if (op.kind === "roster-epoch") {
    const denial = authorizeEpochChange(room, op.members, op.signer);
    if (denial !== null) return denial;
    // `adoptEpoch`, not `applyEpoch`: the signature is already checked, and
    // this half is synchronous by contract so it cannot commit the tx early.
    const result = adoptEpoch(room, {
      epoch: op.epoch,
      signer: op.signer,
      members: op.members,
      sig: op.sig,
    });
    if (!result.ok) return epochReject(result.reason);
    await writeRoom(db, room);
    return null;
  }

  if (op.kind === "rotate-key") {
    // `keyGen` on the room is the generation it is CURRENTLY writing under,
    // and this op does not move it — only the owner's `revokeDevice` mints the
    // new key. So staleness is judged against `rotationPending` too: a notice
    // re-delivered by a reconnect must be a no-op, not a second "pending".
    if (op.keyGen <= room.keyGen) return "stale";
    if (room.rotationPending !== undefined && op.keyGen <= room.rotationPending) {
      return "stale";
    }
    // The generation is recorded; the KEY is not, and must never be — the new
    // key arrives out of band (§6.7 step 4). Minting stops immediately, which
    // is the whole point of the notice: continuing to write into a room no
    // one will read strands the edits with no diagnostic.
    room.rotationPending = op.keyGen;
    await writeRoom(db, room);
    return null;
  }

  if (op.kind === "reset") {
    // One restore point only, and it must move forward. A re-delivered reset
    // (a reconnect, a peer answering a hello) has to be a no-op rather than a
    // second "the shelf was replaced" event: the rows are already there, and
    // the notice in the UI would multiply with every retransmit.
    if (room.reset !== undefined && op.baselineAt <= room.reset.at) return "stale";
    // The ROWS are not written here. They arrive as ordinary `put`/`delete`
    // ops with fresh HLCs and converge by LWW (§5.7: "re-materialising the
    // backup forward"); this op records who authorised that and over which
    // archive, so a peer that sees the baseline move can verify it.
    room.reset = {
      // `sig` is kept, not just verified: it is what lets a peer re-serve this
      // op to a device that was offline when it was first broadcast (§5.6's
      // no-second-delivery gap, closed for reset in `sync.ts`).
      sig: op.sig,
      at: op.baselineAt,
      signer: op.signer,
      epoch: op.epoch,
      sourceRoomId: op.sourceRoomId,
      digest: op.digest,
    };
    await writeRoom(db, room);
    return null;
  }

  if (op.relayUrl === room.relayUrl) return "stale";
  // Staged, not applied: §6.7 makes repointing a room's relay a TRUST PROMPT,
  // because the owner can point every member at a host it controls. The UI
  // confirms; `confirmRehome` commits.
  room.pendingRelayUrl = op.relayUrl;
  await writeRoom(db, room);
  return null;
}

/** Accept a staged rehome. The only path that moves a room's relay URL. */
export async function confirmRehome(db: OwlshelfDB, roomId: string): Promise<boolean> {
  return db.transaction("rw", db.meta, async () => {
    const room = await readRoom(db, roomId);
    if (!room || !room.pendingRelayUrl) return false;
    room.relayUrl = room.pendingRelayUrl;
    delete room.pendingRelayUrl;
    await writeRoom(db, room);
    return true;
  });
}

/**
 * Refuse a staged rehome: clear the prompt without moving the URL.
 *
 * This is a write and it has to exist. A prompt with only "accept" is not a
 * choice — the flag would sit there forever, and a room that keeps asking a
 * question the user already answered is the UI equivalent of a stuck lock.
 */
export async function dismissRehome(db: OwlshelfDB, roomId: string): Promise<boolean> {
  return db.transaction("rw", db.meta, async () => {
    const room = await readRoom(db, roomId);
    if (!room || !room.pendingRelayUrl) return false;
    delete room.pendingRelayUrl;
    await writeRoom(db, room);
    return true;
  });
}
