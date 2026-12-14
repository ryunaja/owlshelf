/**
 * pairing.ts — the QR join fragment (plan §6.7, §15.10, audit-2 N4).
 *
 * ONE minter for create AND re-pair. The fragment carries roomId, relayUrl, the
 * CURRENT keyGen, the room key, and the pinned roster anchor (owner pubkey +
 * owner-signed epoch 1) — everything a joiner needs to join AND to verify
 * ownership, and none of it ever reaches a server.
 *
 * ```
 * owlshelf://join?v=1&r=<roomId>&u=<b64url relayUrl>&g=<keyGen>
 *                &k=<b64url 32B roomKey>&o=<b64url owner Ed25519 pubkey>
 *                &s=<b64url signed epoch-1 roster>
 * ```
 *
 * ── Two carriers, one payload ─────────────────────────────────────────────
 *
 * The fragment above is the STORED form. It is also unopenable: `owlshelf:` is
 * a scheme no OS has registered, so a camera that scans it has nothing to hand
 * the URL to. What the QR encodes is therefore `joinUrl(...)` — the same
 * payload on the app's own origin, e.g. `https://app.example/#join?v=1&r=…`,
 * which the browser opens as the PWA.
 *
 * The payload rides in the HASH, never the query. Query strings are sent to the
 * server, so the room key would land in nginx's access log, in Cloudflare's
 * logs, and in this page's `Referer`; §6.7's invite is a secret. A fragment is
 * never transmitted, and `parseJoinFragment` accepts both carriers plus the
 * `/join?...` path form so a link that lost its `#` still opens.
 *
 * Three fields are load-bearing and each was a real audit finding:
 *
 *  - **`g` travels WITH the key** (review-2 P0-1). After a rotation the room
 *    runs gen 2+, and a re-pair fragment that omits the generation leaves the
 *    joiner sending gen-1 envelopes the owner drops. The generation is never
 *    hardcoded at the join site.
 *  - **`o` + `s` are the trust anchor** (review-2 P0-2). Without a pinned
 *    epoch-1, the joiner accepted whatever roster epoch it saw first, so any
 *    member holding the room key could claim ownership.
 *  - **`s` is signed over SORTED members** (`roster.ts`), so the anchor's bytes
 *    are identical on every device that stores it.
 *
 * ── Refusals are a closed set, not thrown strings ─────────────────────────
 *
 * `parseJoinFragment` returns a typed refusal reason. A caller that renders
 * `String(error)` for a hostile input is one bug away from showing an attacker's
 * text, and the UI needs distinct copy per reason anyway.
 */

import { canonicalJson } from "./canonical";
import { KEY_BYTES, roomKeyBytes } from "./envelope";
import { PUBLIC_KEY_BYTES, b64urlToBytes, bytesToB64url } from "./keys";
import { checkMembers, sortMembers, type SignedEpoch } from "./roster";
import type { Room, RosterMember } from "./stores";
import { normalizeDeviceName } from "./deviceName";

export const JOIN_SCHEME = "owlshelf:";
export const JOIN_HOST = "join";
export const JOIN_VERSION = 1;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// The vocabulary lives in a dependency-free module so a tab can render the copy
// without pulling WebCrypto and the canonical encoder into the page bundle.
import type { JoinReject, MintReject } from "./pairingErrors";
export type { JoinReject } from "./pairingErrors";
export { JOIN_REJECT_COPY, MINT_REJECT_COPY } from "./pairingErrors";

export interface JoinFragment {
  roomId: string;
  relayUrl: string;
  keyGen: number;
  roomKey: string;
  ownerPub: string;
  anchor: SignedEpoch;
}

export type ParseResult =
  | { ok: true; fragment: JoinFragment }
  | { ok: false; reason: JoinReject };

// ─── Mint ──────────────────────────────────────────────────────────────────

export type MintResult = { ok: true; fragment: string } | { ok: false; reason: MintReject };

/**
 * Mint the fragment from a STORED room.
 *
 * Takes the room record, not loose arguments, so a caller cannot pass a roomId
 * and forget the anchor: the pass-4 regression was exactly that — create
 * referencing an unbound room and an undefined anchor, so pairing could not run
 * at all. Every missing piece is a named refusal here.
 */
export function mintJoinFragment(room: Room): MintResult {
  if (!ROOM_ID_PATTERN.test(room.roomId)) return { ok: false, reason: "mint-bad-id" };
  if (typeof room.relayUrl !== "string" || room.relayUrl.trim() === "") {
    return { ok: false, reason: "mint-no-relay" };
  }
  if (!Number.isInteger(room.keyGen) || room.keyGen < 1) {
    return { ok: false, reason: "mint-bad-gen" };
  }
  let keyBytes: Uint8Array<ArrayBuffer>;
  try {
    keyBytes = roomKeyBytes(room.roomKey);
  } catch {
    return { ok: false, reason: "mint-bad-key" };
  }
  if (keyBytes.length !== KEY_BYTES) return { ok: false, reason: "mint-bad-key" };
  if (typeof room.ownerPub !== "string") {
    return { ok: false, reason: "mint-no-owner" };
  }
  let ownerBytes: Uint8Array<ArrayBuffer>;
  try {
    ownerBytes = b64urlToBytes(room.ownerPub);
  } catch {
    return { ok: false, reason: "mint-bad-owner" };
  }
  if (ownerBytes.length !== PUBLIC_KEY_BYTES) {
    return { ok: false, reason: "mint-bad-owner" };
  }
  const anchor = room.rosterAnchor;
  if (!anchor || anchor.epoch !== 1 || anchor.members.length === 0) {
    return { ok: false, reason: "mint-no-anchor" };
  }
  // An anchor whose members do not carry keys cannot be verified by a joiner
  // (roster v2, §5.10). Refusing here is what turns "the room predates v2" into
  // `repairRosters`, instead of handing out a code that fails on the other side.
  if (checkMembers(anchor.members) !== null) return { ok: false, reason: "mint-no-anchor" };

  const params = new URLSearchParams();
  params.set("v", String(JOIN_VERSION));
  params.set("r", room.roomId);
  params.set("u", bytesToB64url(new TextEncoder().encode(room.relayUrl.trim())));
  params.set("g", String(room.keyGen));
  params.set("k", room.roomKey);
  params.set("o", room.ownerPub);
  params.set(
    "s",
    bytesToB64url(
      new TextEncoder().encode(
        canonicalJson({ epoch: 1, members: sortMembers(anchor.members), sig: anchor.sig }),
      ),
    ),
  );

  return {
    ok: true,
    fragment: `${JOIN_SCHEME}//${JOIN_HOST}?${params.toString()}`,
  };
}

// ─── Parse ─────────────────────────────────────────────────────────────────

function refuse(reason: JoinReject): ParseResult {
  return { ok: false, reason };
}

/**
 * The `join?...` payload inside an invite, whichever carrier it arrived on, or
 * `null` when the text is not an invite at all.
 *
 * Three carriers, one payload — the stored fragment, a minted link's hash, and
 * a minted link's path. Splitting them out means the field-level checks below
 * are written once against a single shape instead of once per carrier.
 */
function joinPayload(text: string): string | null {
  // The stored form. A scanner may hand back `owlshelf:join?...` without the
  // slashes, and `new URL` would read that as pathname `join`.
  if (text.startsWith(JOIN_SCHEME)) {
    return text.slice(JOIN_SCHEME.length).replace(/^\/+/, "");
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // `#join?...` — what `joinUrl` mints. Kept ahead of the path check because a
  // link opened from a scan carries the hash and may also carry a stale path.
  if (url.hash.startsWith(`#${JOIN_HOST}`)) return url.hash.slice(1);
  // `/join?...` — the same payload for anything that strips or re-encodes the
  // hash (a QR reader that only understands web URLs, a chat preview).
  if (url.pathname === `/${JOIN_HOST}`) return `${JOIN_HOST}${url.search}`;
  return null;
}

/**
 * The stored invite as a link an OS can open.
 *
 * `owlshelf://` opens nothing on any device that has not registered the scheme,
 * which is every device — scanning it dead-ends. Pointing at the app's own
 * origin instead (`<origin>/#join?...`) makes the camera open the browser, and
 * the PWA reads the hash on boot and raises the join dialog.
 *
 * The payload is placed after `#`, deliberately: see this module's header.
 */
export function joinUrl(fragment: string, origin: string): string {
  const payload = joinPayload(fragment.trim());
  return `${origin.replace(/\/+$/, "")}/#${payload ?? fragment.trim()}`;
}

/**
 * The invite carried by a PAGE url, canonicalised back to the stored form.
 *
 * The app calls this once on boot with `location.href`: a scanned code lands on
 * the app with `#join?...`, and the join dialog wants exactly what the paste
 * field would have taken.
 */
export function inviteFromUrl(pageUrl: string): string | null {
  const payload = joinPayload(pageUrl.trim());
  if (payload === null) return null;
  return `${JOIN_SCHEME}//${payload}`;
}

/**
 * Parse and validate a scanned/pasted fragment.
 *
 * Order matters: cheap shape checks before decoding, and every decode is
 * wrapped, so a hostile string can only ever produce a refusal.
 */
export function parseJoinFragment(text: string): ParseResult {
  const trimmed = text.trim();
  if (trimmed === "") return refuse("not-a-fragment");

  const payload = joinPayload(trimmed);
  if (payload === null) return refuse("not-a-fragment");

  let url: URL;
  try {
    url = new URL(`${JOIN_SCHEME}//${payload}`);
  } catch {
    return refuse("not-a-fragment");
  }
  if (url.protocol !== JOIN_SCHEME) return refuse("not-a-fragment");
  if (url.host !== JOIN_HOST) return refuse("not-a-fragment");

  // Duplicates are refused, not last-wins: two parsers that pick different
  // occurrences of `k` disagree about which key the room uses, and only one of
  // them is talking to the real room.
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (seen.has(key)) return refuse("duplicate-param");
    seen.add(key);
  }

  const version = url.searchParams.get("v");
  if (version !== String(JOIN_VERSION)) return refuse(version === null ? "missing-param" : "bad-version");

  const roomId = url.searchParams.get("r");
  if (roomId === null) return refuse("missing-param");
  if (!ROOM_ID_PATTERN.test(roomId)) return refuse("bad-room-id");

  const relayRaw = url.searchParams.get("u");
  if (relayRaw === null) return refuse("missing-param");
  let relayUrl: string;
  try {
    relayUrl = new TextDecoder().decode(b64urlToBytes(relayRaw)).trim();
  } catch {
    return refuse("bad-relay-url");
  }
  if (!/^wss?:\/\/\S+$/.test(relayUrl)) return refuse("bad-relay-url");

  const genRaw = url.searchParams.get("g");
  if (genRaw === null) return refuse("missing-param");
  if (!/^[1-9][0-9]{0,8}$/.test(genRaw)) return refuse("bad-key-gen");
  const keyGen = Number(genRaw);

  const key = url.searchParams.get("k");
  if (key === null) return refuse("missing-param");
  try {
    if (roomKeyBytes(key).length !== KEY_BYTES) return refuse("bad-room-key");
  } catch {
    return refuse("bad-room-key");
  }

  const owner = url.searchParams.get("o");
  if (owner === null) return refuse("missing-param");
  try {
    if (b64urlToBytes(owner).length !== PUBLIC_KEY_BYTES) return refuse("bad-owner-key");
  } catch {
    return refuse("bad-owner-key");
  }

  const anchorRaw = url.searchParams.get("s");
  if (anchorRaw === null) return refuse("missing-param");
  let anchorJson: string;
  try {
    anchorJson = new TextDecoder().decode(b64urlToBytes(anchorRaw));
  } catch {
    return refuse("bad-anchor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(anchorJson);
  } catch {
    return refuse("bad-anchor");
  }
  // The anchor's owner row must carry the key the fragment pins in `o`: the two
  // fields are the trust root, and a fragment whose halves disagree is refused
  // before any signature is looked at.
  const anchor = readAnchor(parsed, owner);
  if (anchor === null) return refuse("bad-anchor");

  return {
    ok: true,
    fragment: { roomId, relayUrl, keyGen, roomKey: key, ownerPub: owner, anchor },
  };
}

/** Epoch 1, a non-empty member list, exactly one owner, every member keyed, and
 *  that owner's key equal to the fragment's `o`. */
function readAnchor(value: unknown, ownerPub: string): SignedEpoch | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.epoch !== 1) return null;
  if (typeof raw.sig !== "string" || raw.sig === "") return null;
  if (!Array.isArray(raw.members) || raw.members.length === 0) return null;

  const members: RosterMember[] = [];
  for (const item of raw.members) {
    if (typeof item !== "object" || item === null) return null;
    const member = item as Record<string, unknown>;
    if (typeof member.deviceId !== "string" || member.deviceId === "") return null;
    if (typeof member.pub !== "string" || member.pub === "") return null;
    if (
      member.role !== "owner" &&
      member.role !== "manager" &&
      member.role !== "writer" &&
      member.role !== "reader"
    ) {
      return null;
    }
    if (!Number.isInteger(member.addedAt) || (member.addedAt as number) < 0) return null;
    if (member.recovery !== undefined && typeof member.recovery !== "boolean") return null;
    // The name is part of the signed epoch, so it is read here too: dropping it
    // would make every anchor that carries one fail its own signature check
    // ("bad-sig" on an invite that is perfectly good).
    const name = member.name === undefined ? null : normalizeDeviceName(member.name);
    if (member.name !== undefined && name === null) return null;
    const parsedMember: RosterMember = {
      deviceId: member.deviceId,
      pub: member.pub,
      role: member.role,
      addedAt: member.addedAt as number,
    };
    if (member.recovery === true) parsedMember.recovery = true;
    if (name !== null) parsedMember.name = name;
    members.push(parsedMember);
  }
  // One structural gate, shared with the mint and the accept paths. A duplicate
  // id, a key that is not 32 bytes, or two owners all land here.
  if (checkMembers(members) !== null) return null;

  const owner = members.find((member) => member.role === "owner");
  if (!owner || owner.pub !== ownerPub) return null;

  // `signer` is derived, not carried: epoch 1 is owner-signed by construction,
  // and the QR is smaller for not repeating a deviceId the anchor already names.
  return { epoch: 1, signer: owner.deviceId, members: sortMembers(members), sig: raw.sig as string };
}

/** Human copy for each refusal lives in `pairingErrors.ts` and is re-exported
 *  from here for the callers that already dropped `JoinReject` into their
 *  imports. One table, two entry points — never two tables. */
