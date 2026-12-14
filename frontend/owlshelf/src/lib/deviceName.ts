/**
 * deviceName.ts — what this device calls itself, and what it calls others.
 *
 * Device ids are UUIDs. Showing one to a person is a dead end: "3f2a91c0" tells
 * them nothing about which phone is which, and two phones with the same name in
 * the shop are indistinguishable without one. So a device carries a NAME, and
 * it travels inside the signed roster (`RosterMember.name`, §5.10) rather than
 * in a local label table — every device must show the same shelf the same way,
 * and "the owner renamed this phone" is a statement peers can verify.
 *
 * ── Two names, one truth ─────────────────────────────────────────────────
 *
 * `meta["deviceName"]` is THIS device's own name — what it stamps into an anchor
 * it signs, or into the claim it makes when joining. `RosterMember.name` is the
 * roster's record of what each device is called. A device renaming itself writes
 * both: the local record so the next room it creates inherits it, and the epoch
 * so the room agrees. Renaming somebody ELSE writes only the epoch — this device
 * is not their mouthpiece.
 *
 * ── The default ──────────────────────────────────────────────────────────
 *
 * A fresh device answers with a name derived from its platform ("iPhone",
 * "Windows PC"). It is a guess, and it is deliberately a coarse one: it makes
 * the first screen readable without asking the user a question they cannot
 * answer yet, and renaming it is one field away.
 */

import type { OwlshelfDB } from "./db";
import { META_KEYS } from "./stores";

/** Long enough for "Renako's work laptop", short enough to fit a signed field. */
export const DEVICE_NAME_MAX = 48;

/**
 * Trim, collapse inner whitespace, and bound the length.
 *
 * Returns `null` for anything that is not a usable name. Collapsing matters
 * because the name is SIGNED: two devices normalizing differently would produce
 * different epoch bytes from the same text, and the signature would fail with
 * no hint as to why.
 */
export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed === "") return null;
  if ([...collapsed].length > DEVICE_NAME_MAX) return null;
  // Control characters have no place in a label, and a name is re-broadcast to
  // every device's renderer.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(collapsed)) return null;
  return collapsed;
}

/** A coarse platform label, for a device nobody has named yet. */
export function deriveDeviceName(userAgent: string): string {
  const ua = userAgent;
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua) && /Mobile/i.test(ua)) return "Android phone";
  if (/Android/i.test(ua)) return "Android tablet";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/CrOS/i.test(ua)) return "Chromebook";
  if (/Linux/i.test(ua)) return "Linux PC";
  return "This device";
}

function platformName(): string {
  const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator;
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
  return deriveDeviceName(ua);
}

/**
 * This device's name, minting the platform default on first use.
 *
 * The default is PERSISTED rather than recomputed: a name that changes when the
 * browser updates its user agent would silently rewrite the roster on the next
 * room this device creates.
 */
export async function getDeviceName(db: OwlshelfDB): Promise<string> {
  const row = await db.meta.get(META_KEYS.deviceName);
  const stored = normalizeDeviceName((row as { name?: unknown } | undefined)?.name);
  if (stored !== null) return stored;
  const fallback = platformName();
  await db.meta.put({ key: META_KEYS.deviceName, name: fallback });
  return fallback;
}

/**
 * Store this device's own name. Returns the normalized text, so the caller can
 * put the same string in the roster it is about to sign.
 *
 * Throws on an unusable name instead of storing a half-empty field: every
 * caller is a user gesture with a text input in front of it, and a silent
 * "nothing happened" is worse than a refusal it can show.
 */
export async function setDeviceName(db: OwlshelfDB, value: unknown): Promise<string> {
  const name = normalizeDeviceName(value);
  if (name === null) {
    throw new RangeError(`setDeviceName: a name must be 1–${DEVICE_NAME_MAX} characters`);
  }
  await db.meta.put({ key: META_KEYS.deviceName, name });
  return name;
}
