/**
 * roster.ts — signed roster epochs (plan §6.7, §6.4, §8.2, §5.10). 
 *
 * The roster is not a synced table and it is not a mutable field. It is an
 * append-only chain of SIGNED epochs, pinned to an immutable epoch-1 anchor that
 * travels inside the pairing QR. Three consequences, each of which exists to
 * close a specific attack:
 *
 *  1. **A member cannot roster itself.** It holds the room key, so it can read
 *     and write everything — but it cannot produce a signature that verifies
 *     against the key the pinned chain names, so a `roster-epoch` naming itself
 *     fails verification. The dev stopgap this replaces (`outbox.ts`'s
 *     `admitPeerToRoster`) wrote the local roster directly, which meant a
 *     revoked device could re-add itself and defeat revocation entirely.
 *  2. **The pin is the trust root, not the current roster.** A joiner accepts
 *     the QR's epoch-1 anchor first; every later epoch must verify against the
 *     key that epoch names for its signer, and the owner slot in every epoch
 *     must still be the anchor's owner with the anchor's key (review-2 P0-2).
 *     Trusting "the roster I saw first" would let any member that got there
 *     first claim ownership.
 *  3. **The current members are DERIVED** from the highest epoch, so
 *     `Room.roster` and the chain cannot disagree in the code — only in the
 *     database, which is what `assertConsistent` below is for.
 *
 * ── Roster v2: keys, roles, and named recovery devices (§5.10) ────────────
 *
 * Every member carries a `pub`. That single change is what makes the rest
 * checkable: a role is only a claim until the device holding it can sign, and
 * only a key in the signed member record can be checked against a signature.
 *
 * Four roles, plus one flag:
 *
 *   owner    — exactly one, forever. Rotates the key, rehomes, and may do
 *              anything a manager may. Its deviceId and pub are pinned in every
 *              sampled epoch (see `verifyEpoch`) so a later epoch cannot swap in
 *              a different "owner" and quietly transfer the room.
 *   manager  — may admit a device (`admitDevice`) and remove a writer/reader
 *              from the list (`removeMember`). Both are roster-epochs only:
 *              a manager can never rotate the room key, so a removal it signs
 *              removes the member from the bookkeeping WITHOUT taking away the
 *              access their copy of the key still grants. The UI says so; it
 *              must, because pretending otherwise is the lie that gets people
 *              hurt.
 *   writer   — may write rows.
 *   reader   — read-only by intent; the row path's enforcement of that arrives
 *              with op signatures (§5.11), not here. Recorded now so the epoch
 *              that already exists needs no second migration when it does.
 *
 * `recovery` is a FLAG, not a fifth role. A recovery device is still a writer or
 * a reader for everyday purposes; the flag grants exactly one extra authority —
 * signing the in-room restore/reset control op (`mayAuthorizeReset`). It grants
 * no admit, remove, rotate or rehome.
 *
 * Managers exist because a room with one human and several shelves should not
 * need the owner's laptop to add a phone. They are bounded by construction:
 * `authorizeEpochChange` (control.ts) refuses a manager-signed epoch that
 * touches the owner, touches another manager, changes anyone's `pub`, or flips
 * `recovery` — the flag is an authority, so only the owner may hand it out.
 *
 * ── What the chain is NOT ─────────────────────────────────────────────────
 *
 * It is not the revocation mechanism. Revocation is key rotation: a new key is
 * a new hash is effectively a new room (§6.7). The chain is the ack rule's
 * input and the "who is in this room" display; the security boundary is the
 * key, which is why a revoked device's local roster still listing itself
 * grants it nothing.
 */

import { controlSignatureInput, rosterClaimSignatureInput } from "./canonical";
import { b64urlToBytes, PUBLIC_KEY_BYTES, sign, verify } from "./keys";
import type { DeviceKeys } from "./keys";
import type { Room, RosterMember } from "./stores";
import { normalizeDeviceName } from "./deviceName";

/** One signed roster epoch. `sig` covers exactly the bytes
 *  `controlSignatureInput("roster-epoch", roomId, signerDeviceId, {epoch, members})`. */
export interface SignedEpoch {
  epoch: number;
  /** Who signed it. Required for the chain, not just for the mint: a head
   *  signed by a manager must be re-broadcast with the manager's id in the
   *  signature input, so "the anchor's owner signed it" is no longer a usable
   *  assumption once roles exist (§5.10). For epoch 1 it is always the owner,
   *  which is why the QR does not carry it. */
  signer: string;
  /** Sorted by deviceId bytes, so two devices storing the same epoch store the
   *  same array — the signature covers sorted order. */
  members: RosterMember[];
  sig: string;
}

/** Who is signing. A bare `deviceId` was not enough once roles existed: the op's
 *  `signer` must equal the member whose key is used, and passing them separately
 *  is how the two get swapped. */
export interface EpochSigner {
  deviceId: string;
  pub: string;
  priv: string;
}

export type EpochReject =
  | "bad-member"         // a member with no key, an unknown role, a duplicate id
  | "no-owner"           // zero or two owner-role members
  | "owner-changed"      // owner deviceId is not the pinned one
  | "owner-key-mismatch" // owner deviceId matches, but its key is not the pinned one
  | "bad-sig"            // signature does not verify against the named key
  | "stale-epoch"        // epoch <= current — a replay or a rollback
  | "unknown-anchor";    // the room has no pinned anchor to verify against

export type EpochResult = { ok: true; epoch: SignedEpoch } | { ok: false; reason: EpochReject };

/** Sort by deviceId BYTES — the same order the signature covers. */
export function sortMembers(members: readonly RosterMember[]): RosterMember[] {
  return [...members].sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
}

/** A raw Ed25519 public key, base64url. Structural: length is checked, not just
 *  presence, because a 31-byte key fails every verify and would look like a
 *  broken signature forever. */
export function isPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > 200) return false;
  try {
    return b64urlToBytes(value).length === PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
}

const ROLES: readonly RosterMember["role"][] = ["owner", "manager", "writer", "reader"];

/**
 * Every structural rule a member list must satisfy to be signable or
 * acceptable, in one place: `mintEpoch`, `verifyEpoch` and `adoptEpoch` all call
 * it, so a list the mint refuses can never be one the adopt accepts.
 *
 * Returns the reject reason, or null when the list is well-formed. It does NOT
 * compare against an anchor — that is the caller's job, because the mint side
 * has no anchor to compare to.
 */
export function checkMembers(members: readonly RosterMember[]): EpochReject | null {
  if (members.length === 0) return "no-owner";
  const seen = new Set<string>();
  for (const member of members) {
    if (typeof member.deviceId !== "string" || member.deviceId === "" || member.deviceId.length > 200) {
      return "bad-member";
    }
    if (seen.has(member.deviceId)) return "bad-member";
    seen.add(member.deviceId);
    if (!isPublicKey(member.pub)) return "bad-member";
    if (!ROLES.includes(member.role)) return "bad-member";
    if (!Number.isInteger(member.addedAt) || member.addedAt < 0) return "bad-member";
    if (member.recovery !== undefined && typeof member.recovery !== "boolean") return "bad-member";
    // A name is a label inside the signature, so it is checked like one: bounded
    // and already normalized, because two devices normalizing the same text
    // differently is a signature that verifies on one and fails on the other.
    if (member.name !== undefined) {
      const name = normalizeDeviceName(member.name);
      if (name === null || name !== member.name) return "bad-member";
    }
  }
  return members.filter((member) => member.role === "owner").length === 1 ? null : "no-owner";
}

/** Exactly one owner, and its key is present. */
function ownerOf(members: readonly RosterMember[]): RosterMember | null {
  const owners = members.filter((member) => member.role === "owner");
  return owners.length === 1 ? owners[0] : null;
}

/** The member with this deviceId, from the current (derived) roster. */
export function memberOf(room: Room, deviceId: string): RosterMember | null {
  return room.roster.find((member) => member.deviceId === deviceId) ?? null;
}

/**
 * True when this device may change the roster's membership list.
 *
 * Owner or manager — but "may change the list" is not "may change it any way":
 * `authorizeEpochChange` in control.ts holds the per-delta rules, and a manager
 * that steps outside them has its epoch refused even though this returns true.
 * Keeping the coarse check here and the delta rules there means the UI can ask
 * "show me Remove?" without duplicating the policy.
 */
export function canManage(room: Room, deviceId: string): boolean {
  const member = memberOf(room, deviceId);
  return member !== null && (member.role === "owner" || member.role === "manager");
}

/**
 * True when this device may sign the in-room restore (7a's `restore` path).
 *
 * Owner, or a member carrying the `recovery` flag. That is the whole point of a
 * *named* recovery device: when the owner is gone, the room can be restored by
 * something the owner designated while it was still here — not by whichever
 * device happens to hold the key. Consumed by `restoreBackup` (`backupImport.ts`)
 * and by `verifyOp` for the `reset` control op, which is the fourth kind in
 * `canonical.ts`'s union — a deliberate widening of §6.4's three.
 */
export function mayAuthorizeReset(room: Room, deviceId: string): boolean {
  const member = memberOf(room, deviceId);
  if (member === null) return false;
  return member.role === "owner" || member.recovery === true;
}

/**
 * Mint one epoch with the signer's own key.
 *
 * Throws on a malformed input rather than returning a refusal: this is the MINT
 * side, and a caller that asks for an unsigned epoch — or an epoch whose owner
 * row is somebody else's key — has a bug, not a hostile peer.
 */
export async function mintEpoch(
  roomId: string,
  signer: EpochSigner,
  epoch: number,
  members: readonly RosterMember[],
): Promise<SignedEpoch> {
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error("mintEpoch: the epoch must be a positive integer");
  }
  const sorted = sortMembers(members);
  const shape = checkMembers(sorted);
  if (shape !== null) throw new Error(`mintEpoch: ${shape}`);

  const owner = ownerOf(sorted)!;
  if (owner.deviceId !== signer.deviceId) {
    throw new Error("mintEpoch: the owner row names a different device");
  }
  if (owner.pub !== signer.pub) {
    throw new Error("mintEpoch: the owner row carries a different key");
  }

  const input = controlSignatureInput("roster-epoch", roomId, signer.deviceId, {
    epoch,
    members: sorted,
  });
  return { epoch, signer: signer.deviceId, members: sorted, sig: await sign(signer.priv, input) };
}

/**
 * Verify one epoch against a pinned owner key.
 *
 * `roomId` and the owner's deviceId are inputs, not lookups: the caller passes
 * the room's own id and the owner id FROM THE ANCHOR, so a candidate epoch that
 * names a different owner cannot even reach the signature check with a
 * consistent input.
 *
 * The signature is checked against `ownerPub` — the one key the room is pinned
 * to — NOT against the key the epoch carries for the owner. The member-record
 * comparison below is what makes that difference observable: an epoch that
 * moves the owner's key is refused before the signature is even tried, with a
 * reason that says which of the two rules broke.
 */
export async function verifyEpoch(
  roomId: string,
  ownerPub: string,
  ownerDeviceId: string,
  epoch: SignedEpoch,
): Promise<EpochReject | null> {
  const shape = checkMembers(epoch.members);
  if (shape !== null) return shape;
  const owner = ownerOf(epoch.members);
  if (owner === null) return "no-owner";
  if (owner.deviceId !== ownerDeviceId) return "owner-changed";
  if (owner.pub !== ownerPub) return "owner-key-mismatch";
  let input: Uint8Array<ArrayBuffer>;
  try {
    input = controlSignatureInput("roster-epoch", roomId, ownerDeviceId, {
      epoch: epoch.epoch,
      members: epoch.members,
    });
  } catch {
    return "bad-sig";
  }
  return (await verify(ownerPub, input, epoch.sig)) ? null : "bad-sig";
}

/**
 * Why a roster chain delivered alongside a snapshot was refused. Distinct from
 * `EpochReject` because the question is different: not "may I adopt this epoch"
 * but "does this chain prove the owner whose rows I am about to materialise".
 */
export type ChainReject = "unknown-anchor" | "no-chain" | "bad-chain" | "anchor-mismatch";

/**
 * Verify a signed roster chain against the room's pinned owner key.
 *
 * Gate F: "a post-compaction joiner verifies ownership through the snapshot's
 * epoch chain". Once compaction drops the ops, the events that admitted a device
 * are gone, so the chain is the only evidence left of who may admit whom — and
 * evidence delivered inside a file is worth exactly what its root is worth. The
 * root is `ownerPub`, pinned out of band by the QR (or minted locally at
 * create), never by anything a peer sent.
 *
 * Two rules, and the second is the one that catches a fork:
 *
 *  1. every epoch's signature verifies against `ownerPub`, with the anchor's own
 *     owner deviceId as the signer — so no epoch can move the owner or its key
 *     (that is `verifyEpoch`'s job, reused rather than re-derived);
 *  2. an epoch whose number equals the ANCHOR's must be the anchor itself, byte
 *     for byte. A different epoch 1 is another room's genesis wearing this
 *     room's id; accepting it would make the chain self-consistent while this
 *     room's pin became decoration.
 *
 * Epochs may have HOLES — `adoptEpoch` allows a joiner that only ever saw epoch
 * 5 — so this checks what is present, never what is missing. It returns the
 * refusal rather than a boolean because a caller that logs "chain refused" with
 * no reason is the caller that ships the bug above.
 *
 * NOT adopted here: this is a READ of the chain. Writing it belongs to
 * `applyEpoch`, where a control op's epoch becomes this device's head; a
 * snapshot is a statement about the past, and letting it rewrite the head would
 * give two writers to one invariant.
 */
export async function verifyRosterChain(room: Room, chain: unknown): Promise<ChainReject | null> {
  if (!room.ownerPub || !room.rosterAnchor) return "unknown-anchor";
  const anchorOwner = ownerOf(room.rosterAnchor.members);
  if (anchorOwner === null || anchorOwner.pub !== room.ownerPub) return "unknown-anchor";
  if (!Array.isArray(chain) || chain.length === 0) return "no-chain";

  let previous = 0;
  for (const entry of chain) {
    if (entry === null || typeof entry !== "object") return "bad-chain";
    const epoch = entry as SignedEpoch;
    if (!Number.isInteger(epoch.epoch) || epoch.epoch <= previous) return "bad-chain";
    previous = epoch.epoch;
    if (
      epoch.epoch === room.rosterAnchor.epoch &&
      (epoch.sig !== room.rosterAnchor.sig || epoch.signer !== room.rosterAnchor.signer)
    ) {
      return "anchor-mismatch";
    }
    const rejection = await verifyEpoch(room.roomId, room.ownerPub, anchorOwner.deviceId, epoch);
    if (rejection !== null) return "bad-chain";
  }
  return null;
}

/**
 * Adopt an upstream epoch, or explain why it was refused.
 *
 * Monotonic and strictly forward. A replay of the current epoch is a no-op that
 * reports `stale-epoch` rather than an error, because catch-up re-delivers
 * epochs on every resume and a no-op is the correct response to a duplicate.
 *
 * Verification happens FIRST and outside any transaction: `verifyEpoch` calls
 * `crypto.subtle`, whose promise is not backed by an IndexedDB request, so
 * awaiting it inside a Dexie transaction lets the transaction auto-commit
 * ("Transaction committed too early" — found by execution, twice). Callers that
 * are already inside a transaction use `adoptEpoch` below.
 */
export async function applyEpoch(room: Room, incoming: SignedEpoch): Promise<EpochResult> {
  if (!room.ownerPub) return { ok: false, reason: "unknown-anchor" };

  const anchor = room.rosterAnchor;
  if (!anchor) return { ok: false, reason: "unknown-anchor" };
  const anchorOwner = ownerOf(anchor.members);
  if (anchorOwner === null) return { ok: false, reason: "no-owner" };

  if (incoming.epoch <= (room.rosterEpoch ?? 1)) return { ok: false, reason: "stale-epoch" };

  const rejection = await verifyEpoch(room.roomId, room.ownerPub, anchorOwner.deviceId, incoming);
  if (rejection !== null) return { ok: false, reason: rejection };

  return adoptEpoch(room, incoming);
}

/**
 * The mutation half of `applyEpoch`, with NO cryptography — safe to call inside
 * a Dexie transaction.
 *
 * The caller has already verified the signature, which is the only part that
 * needs `crypto.subtle`. This re-checks every STRUCTURAL rule, and the one that
 * can still have moved since verification (staleness). Both are pure functions
 * of the two records, so a caller that skipped them cannot be talked into
 * accepting a chain the owner did not sign.
 *
 * Note what a manager-signed epoch does NOT need here: the delta rules
 * (`authorizeEpochChange`) live in control.ts, because they compare against the
 * current roster at the moment of application rather than against the anchor.
 */
export function adoptEpoch(room: Room, incoming: SignedEpoch): EpochResult {
  if (!room.ownerPub) return { ok: false, reason: "unknown-anchor" };

  const anchor = room.rosterAnchor;
  if (!anchor) return { ok: false, reason: "unknown-anchor" };
  const anchorOwner = ownerOf(anchor.members);
  if (anchorOwner === null) return { ok: false, reason: "no-owner" };

  const shape = checkMembers(incoming.members);
  if (shape !== null) return { ok: false, reason: shape };
  const incomingOwner = ownerOf(incoming.members);
  if (incomingOwner === null) return { ok: false, reason: "no-owner" };
  if (incomingOwner.deviceId !== anchorOwner.deviceId) return { ok: false, reason: "owner-changed" };
  if (incomingOwner.pub !== room.ownerPub) return { ok: false, reason: "owner-key-mismatch" };
  if (incoming.epoch <= (room.rosterEpoch ?? 1)) return { ok: false, reason: "stale-epoch" };

  const sorted: SignedEpoch = {
    epoch: incoming.epoch,
    signer: incoming.signer,
    members: sortMembers(incoming.members),
    sig: incoming.sig,
  };

  // The chain keeps every epoch it has seen, sorted, holes allowed: a member
  // that joined at epoch 5 never saw 2..4, and rejecting a gap would mean it
  // could never adopt 6 either. Authority is the signature, not contiguity —
  // §8.2 wants the chain so a post-compaction joiner can walk it, and a hole is
  // visible there rather than fatal.
  const chain = [...(room.rosterChain ?? []), sorted].sort((a, b) => a.epoch - b.epoch);
  room.rosterChain = chain;
  room.rosterEpoch = sorted.epoch;
  room.roster = sorted.members;
  return { ok: true, epoch: sorted };
}

/**
 * The invariant that makes the duplication safe.
 *
 * `Room.roster` is a DERIVED view of the chain's head, kept because every
 * existing consumer (`decideAck`, the profile list) reads it. This returns the
 * list of ways they disagree, so a harness test can assert "none".
 */
export function assertConsistent(room: Room): string[] {
  const problems: string[] = [];
  if (!room.rosterAnchor) return problems;

  const epoch = room.rosterEpoch ?? 1;
  if (epoch === 1) {
    const anchorSig = room.rosterAnchor.sig;
    if (room.rosterChain !== undefined) {
      const head = room.rosterChain.filter((entry) => entry.epoch === 1)[0];
      if (head !== undefined && head.sig !== anchorSig) {
        problems.push("epoch 1 in the chain is not the anchor");
      }
    }
  }

  const head = (room.rosterChain ?? []).reduce<SignedEpoch | null>(
    (best, entry) => (best === null || entry.epoch > best.epoch ? entry : best),
    null,
  );
  if (head === null) {
    if (room.roster.length !== room.rosterAnchor.members.length) {
      problems.push("roster has no chain but differs from the anchor");
    }
    return problems;
  }
  if (head.epoch !== epoch) problems.push(`chain head is epoch ${head.epoch}, room says ${epoch}`);
  if (JSON.stringify(head.members) !== JSON.stringify(sortMembers(room.roster))) {
    problems.push("roster is not the chain head");
  }
  return problems;
}

// ─── Admission: the signed claim (§5.10) ──────────────────────────────────

/**
 * What a joining device sends back, signed with its OWN key, to prove that the
 * key it is offering is a key it holds.
 *
 * Without this, `admitDevice(peerDeviceId, pub)` would record a key the wire
 * merely asserted: the first peer to claim deviceId X with its own public key
 * would own X in every epoch after — and a hostile relay is exactly the party
 * that gets to answer first. The signature makes a claim unforgeable for
 * somebody else's id; the `nonce` makes it single-use, so a device the owner
 * removed cannot replay its old admission.
 */
export interface RosterClaim {
  kind: "roster-claim";
  roomId: string;
  deviceId: string;
  pub: string;
  /** What the device calls itself. Signed with the rest of the claim, so the
   *  owner can copy it into the epoch without trusting the socket. */
  name?: string;
  /** The roster epoch the candidate believes is current. Bound into the
   *  signature so a claim cannot be replayed into a different generation of the
   *  roster than the one it was made against. */
  epoch: number;
  nonce: string;
  sig: string;
}

/** A challenge nonce: 18 bytes of base64url, so ~24 chars on the wire. */
export function mintRosterNonce(random: (bytes: number) => Uint8Array): string {
  const bytes = random(18);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Read a claim from an untrusted body. Every field is checked and unknown
 * fields are dropped, for the same reason `readControlOp` does it: the claim is
 * re-broadcast to the signer's own verification path, so passing an unvetted
 * field along is how the verification becomes decorative.
 */
export function readRosterClaim(value: unknown): RosterClaim | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.kind !== "roster-claim") return null;
  const bounded = (field: unknown): field is string =>
    typeof field === "string" && field.length > 0 && field.length <= 200;
  if (!bounded(body.roomId) || !bounded(body.deviceId) || !bounded(body.nonce)) return null;
  if (typeof body.sig !== "string" || body.sig === "") return null;
  if (!Number.isInteger(body.epoch) || (body.epoch as number) < 1) return null;
  if (!isPublicKey(body.pub)) return null;
  // A malformed name is DROPPED, not fatal: the admission proof is the signature
  // over the key, and refusing a claim over a cosmetic field would lock a device
  // out of its own shelf over a typo.
  const claimed = body.name === undefined ? null : normalizeDeviceName(body.name);
  return {
    kind: "roster-claim",
    roomId: body.roomId,
    deviceId: body.deviceId,
    pub: body.pub,
    ...(claimed === null ? {} : { name: claimed }),
    epoch: body.epoch as number,
    nonce: body.nonce,
    sig: body.sig,
  };
}

/** Sign a claim for this device's own key and the owner's challenge nonce. */
export async function mintRosterClaim(
  room: Room,
  keys: DeviceKeys,
  deviceId: string,
  nonce: string,
  deviceName?: string,
): Promise<RosterClaim> {
  if (nonce === "") throw new Error("mintRosterClaim: the challenge nonce is empty");
  const epoch = room.rosterEpoch ?? 1;
  const name = deviceName === undefined ? undefined : (normalizeDeviceName(deviceName) ?? undefined);
  const input = rosterClaimSignatureInput(room.roomId, deviceId, keys.pub, epoch, nonce, name);
  return {
    kind: "roster-claim",
    roomId: room.roomId,
    deviceId,
    pub: keys.pub,
    ...(name === undefined ? {} : { name }),
    epoch,
    nonce,
    sig: await sign(keys.priv, input),
  };
}

/**
 * Verify a claim against the key it carries.
 *
 * `true` means "whoever wrote this holds the private key for `claim.pub`". It
 * says nothing about whether `claim.pub` is the right key for `claim.deviceId`
 * — the caller compares it with the epoch's key for that device, and refuses a
 * mismatch instead of letting the claim substitute a new key.
 */
export async function verifyRosterClaim(claim: RosterClaim): Promise<boolean> {
  let input: Uint8Array<ArrayBuffer>;
  try {
    input = rosterClaimSignatureInput(
      claim.roomId,
      claim.deviceId,
      claim.pub,
      claim.epoch,
      claim.nonce,
      claim.name,
    );
  } catch {
    return false;
  }
  return verify(claim.pub, input, claim.sig);
}
