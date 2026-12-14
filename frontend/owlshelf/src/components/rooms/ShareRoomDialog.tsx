/**
 * ShareRoomDialog.tsx — the owner's half of §6.7, and the member's leave path.
 *
 * What §6.7 asks this screen to say, and why each line exists:
 *
 *  - **The invite is the key.** "Anyone with this code can read and edit this
 *    shelf" is not boilerplate: the fragment carries the 32-byte room key, and
 *    a screenshot in a group chat is a full grant.
 *  - **Removing a device is a rotation.** §6.7's v1 choice is revoke → rotate →
 *    ALL members re-pair, so the confirm step says so instead of implying a
 *    single device is dropped and everyone else sails on.
 *  - **A removed device keeps its copy.** Leaving or being removed is not an
 *    erase (the purge set is local, §15.17); disclosing it here is one of the
 *    two custody events the plan names.
 *  - **The notice is a pointer, not a credential.** If no peer was connected at
 *    rotation time the signed notice was not delivered, and the dialog says
 *    that plainly rather than claiming a delivery that did not happen. Control
 *    ops are not in the op log yet (`docs/archive/owlshelf-code-vs-plan.md` §5.6), so a
 *    rotation cannot be healed later — the key moves and the relay routes by its
 *    hash. The roster head and the baseline reset CAN be, because both are
 *    re-served on presence (`sync.ts`); that is the difference the copy draws.
 *
 * The QR is minted by the WORKER from the STORED room (`pairing-mint`), never
 * assembled here: the fragment has to carry the current `keyGen` and the pinned
 * anchor, and a tab that built it from a roomId would forget both (N4).
 */

import { useEffect, useState } from "react";
import { Check, Copy, HardDriveDownload, ShieldAlert, Users, X } from "lucide-react";
import { backup, pairing, useRoomInfo, useSyncHealth } from "@/lib/hooks";
import { downloadBytes } from "@/lib/download";
import { describePairingFailure } from "@/lib/pairingErrors";
import { joinUrl } from "@/lib/pairing";
import { copyText } from "@/lib/clipboard";
import { ShareQr } from "./ShareQr";
import { RestoreBackupPanel } from "./RestoreBackupPanel";
import { RoomSyncPill } from "./SyncStatusPill";

export interface ShareRoomDialogProps {
  open: boolean;
  roomId: string;
  roomName: string;
  onClose: () => void;
  /** The leave committed and this shelf's copy is gone. The caller leaves the
   *  shelf screen here: staying would put the user in a shelf whose rows were
   *  just purged, where every edit is refused. */
  onLeft?: () => void;
}

export function ShareRoomDialog({ open, roomId, roomName, onClose, onLeft }: ShareRoomDialogProps) {
  if (!open) return null;
  return <ShareRoomBody roomId={roomId} roomName={roomName} onClose={onClose} onLeft={onLeft} />;
}

interface MintState {
  keyGen: number;
  fragment?: string;
  error?: string;
}

interface ShareRoomBodyProps {
  roomId: string;
  roomName: string;
  onClose: () => void;
  onLeft?: () => void;
}

function ShareRoomBody({ roomId, roomName, onClose, onLeft }: ShareRoomBodyProps) {
  // The live half (roster, key generation, rotation flags) comes from IndexedDB;
  // the worker half (deviceId, ownership, engine status) is polled while the
  // dialog is open. 1.5 s is a presence indicator, not a progress bar.
  const { room, info } = useRoomInfo(roomId, 1_500);
  // The badge's own state: pushed by the worker's `sync-status` events, so it
  // also reflects a failure that happened before this dialog opened.
  const health = useSyncHealth(roomId);

  const [mint, setMint] = useState<MintState | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  const [confirmDevice, setConfirmDevice] = useState<string | null>(null);
  const [revoked, setRevoked] = useState<{
    device: string;
    notified: boolean;
    rotated: boolean;
  } | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  /** Which device's name is being edited inline, and the draft. */
  const [renamingDevice, setRenamingDevice] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState<string | null>(null);
  const [renameNotice, setRenameNotice] = useState("");
  const [leaving, setLeaving] = useState(false);
  // Backup state is local to the form: the password must not survive the
  // dialog, and a completed export is a one-shot fact, not a subscription.
  const [exportOpen, setExportOpen] = useState(false);
  const [exportPassword, setExportPassword] = useState("");
  const [exportConfirm, setExportConfirm] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [exportWarnings, setExportWarnings] = useState<string[] | null>(null);
  // Restoring is the OTHER half of the backup section: it writes into THIS
  // shelf instead of making a new one, so it is scoped to the room, not to the
  // file the user happens to be holding.
  const [restoreOpen, setRestoreOpen] = useState(false);

  const keyGen = room?.keyGen ?? 0;
  const me = info?.deviceId ?? null;
  const isOwner = info?.isOwner ?? false;
  /**
   * Owner OR manager: may take a writer/reader off the list. Separate from
   * `isOwner` because a manager can manage the list but cannot rotate the key —
   * and that difference is the whole copy of the confirm step below.
   */
  const canManage = info?.canManage ?? false;
  /**
   * The worker could not read this device's id. That is UNKNOWN ownership, not
   * "somebody else owns it": on a fresh profile whose id read failed, the old
   * copy told the owner their own shelf "was shared with you by its owner" and
   * offered a Leave button that deletes the local copy. Nothing on this screen
   * may claim to know who owns the shelf until the id is readable.
   */
  const identityUnknown = info?.identityUnknown ?? false;
  /**
   * This store created the shelf and no longer holds the identity that did, so
   * nothing here can manage it — and nothing can fix it from this device. The
   * only honest action is to say so and offer to remove the unusable copy.
   * `docs/archive/owlshelf-ownership-succession.md` §4.7.
   */
  const orphaned = info?.orphaned ?? false;
  const members = room?.roster ?? [];
  const online = new Set(info?.peers ?? []);
  /**
   * Whether the Remove control is offered for a member.
   *
   * The same rules the worker enforces, mirrored so the button is not offered
   * for an action that would be refused: an owner may remove anyone but itself;
   * a manager may only remove a plain writer or reader — not the owner, not
   * another manager, and not a recovery device, because the flag is an authority
   * the owner handed out.
   */
  const canRemove = (member: (typeof members)[number]): boolean => {
    if (!canManage || me === null || member.deviceId === me) return false;
    if (isOwner) return true;
    return member.role !== "owner" && member.role !== "manager" && member.recovery !== true;
  };

  /**
   * Whether the role control is offered for a member.
   *
   * Mirrors `setMemberRole`: the owner row is not editable here (handing the
   * shelf to another device is succession, not a dropdown), you cannot change
   * your own role, and a manager may only flip a plain writer/reader.
   */
  const canSetRole = (member: (typeof members)[number]): boolean => {
    if (!canManage || me === null) return false;
    if (member.deviceId === me || member.role === "owner") return false;
    if (isOwner) return true;
    if (member.recovery === true) return false;
    return member.role === "writer" || member.role === "reader";
  };

  /** The roles this viewer may assign to that member. */
  const roleOptionsFor = (member: (typeof members)[number]): Array<
    "manager" | "writer" | "reader"
  > => (isOwner ? ["manager", "writer", "reader"] : member.role === "owner" ? [] : ["writer", "reader"]);

  /** The recovery flag is an authority the OWNER hands out, never a manager. */
  const canSetRecovery = (member: (typeof members)[number]): boolean =>
    isOwner && me !== null && member.deviceId !== me && member.role !== "owner";

  /**
   * Who may rename a device. Naming yourself is always allowed — it is a
   * statement about your own device — and `setMemberName` accepts it at any
   * role. Renaming somebody else needs a signed epoch, so it is owner/manager,
   * and a manager only over the devices it can already remove.
   */
  const canRename = (member: (typeof members)[number]): boolean => {
    if (me === null) return false;
    if (member.deviceId === me) return true;
    if (!canManage) return false;
    return isOwner || member.role === "writer" || member.role === "reader";
  };

  // Re-mint whenever the room's generation moves: after a revoke the owner must
  // hand out the NEW code, and a code from the old generation would send the
  // recipient straight back to a hash nobody reads (§6.7 step 4).
  //
  // Owner AND manager mint (§5.10). A manager can already admit a writer or
  // reader by signing an epoch, so withholding the invite would hide a control
  // without taking the capability away — the invite is only how the key travels.
  // A plain member never mints: it holds the key but may not enlarge the roster,
  // and a screen that kept a live key string in state would be the wrong default
  // even when it never rendered it.
  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    void pairing
      .mint(roomId)
      .then((reply) => {
        if (cancelled) return;
        setMint(
          reply.ok
            ? { keyGen, fragment: reply.fragment }
            : { keyGen, error: describePairingFailure(reply.reason) },
        );
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setMint({
          keyGen,
          error: cause instanceof Error ? cause.message : "Could not build an invite.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [roomId, keyGen, canManage]);

  // A stale mint (previous generation) is treated as "not yet" rather than
  // shown: displaying the old code for a frame is how someone scans the wrong
  // one. No `setX` in the effect body above, so this stays a pure derivation.
  const fragment = mint !== null && mint.keyGen === keyGen ? (mint.fragment ?? null) : null;
  const mintError = mint !== null && mint.keyGen === keyGen ? (mint.error ?? "") : "";

  // What the QR encodes and what Copy hands over: the SAME payload on the app's
  // own origin, because `owlshelf://` is a scheme no camera can open. The
  // payload stays in the hash so the room key never reaches a server log —
  // `joinUrl` documents why, and `parseJoinFragment` accepts both carriers.
  const invite = fragment === null ? null : joinUrl(fragment, window.location.origin);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    if (!invite) return;
    const ok = await copyText(invite);
    if (ok) {
      setCopied(true);
      setError("");
    } else {
      setError("Your browser blocked the clipboard. Select the code and copy it by hand.");
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusyDevice(deviceId);
    setError("");
    try {
      const reply = await pairing.revoke(roomId, deviceId);
      if (!reply.ok) {
        setError(describePairingFailure(reply.reason));
        return;
      }
      setRevoked({
        device: deviceId,
        notified: reply.notified ?? false,
        // Absent means "the worker predates this field"; the safe reading is
        // that no key was rotated, because claiming rotation that did not
        // happen is the error that gets someone hurt.
        rotated: reply.rotated ?? false,
      });
      setConfirmDevice(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove that device.");
    } finally {
      setBusyDevice(null);
    }
  };

  const handleRole = async (
    deviceId: string,
    role: "manager" | "writer" | "reader",
    recovery?: boolean,
  ) => {
    setBusyDevice(deviceId);
    setError("");
    try {
      const reply = await pairing.setRole(roomId, deviceId, role, recovery);
      // The roster comes back through `useRoomInfo`'s liveQuery, so a refusal
      // shows up as "the row did not change" — never as a silent success.
      if (!reply.ok) setError(describePairingFailure(reply.reason));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change that role.");
    } finally {
      setBusyDevice(null);
    }
  };

  const handleRename = async (deviceId: string) => {
    setSavingName(deviceId);
    setError("");
    try {
      const reply = await pairing.rename(roomId, deviceId, nameDraft);
      if (!reply.ok) {
        setError(describePairingFailure(reply.reason));
        return;
      }
      setRenamingDevice(null);
      // Two different truths, and the dialog must not blur them: a device that
      // cannot sign an epoch (a plain writer/reader naming itself) has written a
      // LOCAL name only, while a signed rename simply found nobody to tell.
      const localOnly = deviceId === me && !canManage;
      setRenameNotice(
        localOnly
          ? "Saved on this device. The other devices will show it once the owner renames it from theirs."
          : reply.notified === true
            ? ""
            : "Saved. No other device was reachable, so they will see it on the next sync.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save that name.");
    } finally {
      setSavingName(null);
    }
  };

  const handleLeave = async () => {
    setLeaving(true);
    setError("");
    try {
      await pairing.leave(roomId);
      // The purge committed: `roomId` is no longer a room on this device. Close
      // first so the dialog cannot outlive the screen it belongs to, then hand
      // the caller the exit — a refresh would otherwise be the only way out of
      // a shelf whose profile row (the room itself) has just been deleted.
      onClose();
      onLeft?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not leave this shelf.");
    } finally {
      setLeaving(false);
    }
  };

  const handleExport = async () => {
    if (exportPassword.length < 8) {
      setExportError("Use at least 8 characters. This password is the only way back into the file.");
      return;
    }
    if (exportPassword !== exportConfirm) {
      setExportError("The two passwords do not match.");
      return;
    }
    setExporting(true);
    setExportError("");
    try {
      const result = await backup.export(roomId, exportPassword);
      downloadBytes(result.bytes, result.filename, "application/zip");
      setExportWarnings(result.warnings);
      setExportPassword("");
      setExportConfirm("");
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : "The backup could not be written.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-room-title"
        style={{ maxWidth: 480 }}
      >
        <div className="dialog-header">
          <div>
            <h2 id="share-room-title" className="dialog-title">
              {/* A manager shares too now (§5.10), so the title is the same
                  verb for both; the subtitle carries the difference. */}
              {canManage ? `Share “${roomName}”` : `“${roomName}” devices`}
            </h2>
            <p className="dialog-subtitle">
              {identityUnknown
                ? "This device's identity could not be read, so the app cannot tell whether you own this shelf."
                : orphaned
                  ? "The device that created this shelf is no longer in this browser, so it cannot be managed from here."
                  : isOwner
                    ? "One code, one shelf. Share it in person or through a channel you trust."
                    : canManage
                      ? "You can add devices and take one off this list. Only the owner can change the shelf key."
                      : "This shelf was shared with you by its owner."}
            </p>
          </div>
          <button className="dialog-close" onClick={onClose} aria-label="Close">
            <X size={18} strokeWidth={2} />
          </button>
        </div>

        <div className="dialog-divider" />

        <div className="dialog-body share-body">
          {revoked && (
            <div className="share-callout" role="status">
              <ShieldAlert size={16} strokeWidth={2} />
              <div>
                <p className="share-callout-title">
                  {revoked.rotated
                    ? `Removed ${shortId(revoked.device)}. The key is new.`
                    : `Removed ${shortId(revoked.device)} from the list.`}
                </p>
                <p className="share-callout-detail">
                  {revoked.rotated ? (
                    <>
                      {revoked.notified
                        ? "That device was connected and has been told to stop writing. It still holds the old key, so its copy is not erased."
                        : "That device was not connected, so it was not told. It still holds the old key and keeps writing to its own copy until it re-pairs — the copy is not erased either way."}
                      {" "}Hand the new code below to every device you want to keep.
                    </>
                  ) : (
                    <>
                      Its copy of the shelf key still works, so it can still read this shelf and
                      still write to its own copy — it just does not count as a device here any
                      more. Only the owner can re-key the shelf, and that is what actually cuts it
                      off.
                    </>
                  )}
                </p>
              </div>
            </div>
          )}

          {info === null ? (
            // Ownership needs `getDeviceId`, which only the worker can answer.
            // Rendering the member view while that is in flight would flash a
            // "Leave this shelf" button at the owner.
            <p className="field-hint">Checking this device…</p>
          ) : orphaned ? (
            /*
              Not "shared with you by its owner" — that says somebody else owns
              it, and the user's own data is sitting right there. Not an invite
              either: re-pairing would admit a MEMBER to a room whose owner key
              no longer exists, i.e. one more permanent ghost. State the loss,
              name the only two things that are true, and offer nothing that
              claims to repair it.
            */
            <p className="share-meta">
              This shelf was created here before this browser's storage was cleared, so the
              device that owns it is gone: this copy still syncs items with any device that
              holds the key, but no device can be added, removed or re-keyed again. Relay:{" "}
              {room?.relayUrl ?? "none set"} · key generation {keyGen}
            </p>
          ) : canManage ? (
            <>
              {invite ? (
                <div className="share-qr-row">
                  <ShareQr text={invite} />
                  <div className="share-qr-side">
                    <button className="btn-primary" onClick={handleCopy} type="button">
                      {copied ? <Check size={14} strokeWidth={2.4} /> : <Copy size={14} strokeWidth={2} />}
                      {copied ? "Copied" : "Copy invite"}
                    </button>
                    <p className="field-hint">
                      Anyone with this code can read and edit this shelf. It contains the room
                      key — treat it like a password.
                      {!isOwner &&
                        " A device that joins from your invite is added as a writer; only the owner can make one a manager."}
                    </p>
                  </div>
                </div>
              ) : mintError ? (
                <p className="field-error" role="alert">
                  {mintError}
                </p>
              ) : (
                <p className="field-hint">Building the invite…</p>
              )}

              {invite && (
                <details className="share-text-block">
                  <summary>Show as text</summary>
                  <textarea
                    className="field-input share-invite-text"
                    value={invite}
                    readOnly
                    rows={4}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </details>
              )}

              <p className="share-meta">
                Relay: {room?.relayUrl ?? "none set — this shelf cannot sync yet"} · key
                generation {keyGen}
              </p>
            </>
          ) : identityUnknown ? (
            // Not "the owner's device can show a code": this device may BE the
            // owner's device and simply failed to read its id. Say what is
            // wrong and what fixes it, and offer nothing destructive.
            <p className="share-meta">
              Could not read this device's id — the app cannot tell whether this device owns the
              shelf, so it will not show an invite code or offer to leave. Reload the page; if it
              keeps failing, check that this browser allows the app to store data. Relay:{" "}
              {room?.relayUrl ?? "none set"} · key generation {keyGen}
            </p>
          ) : (
            <p className="share-meta">
              Only the owner's device can show an invite code. Relay:{" "}
              {room?.relayUrl ?? "none set"} · key generation {keyGen}
            </p>
          )}

          {/*
            The status the badge exists for. Before it, a shelf that had stopped
            syncing said nothing anywhere a user could see, and the close code
            that explained it was only in the dev panel.
          */}
          <div className="share-status-row">
            <RoomSyncPill roomId={roomId} />
          </div>
          {health?.trouble && (
            <p className={health.tone === "error" ? "field-error" : "field-hint"} role="status">
              {health.detail}
              {health.trouble.kind === "rotation" &&
                " Ask the owner for a fresh invite and use Re-pair."}
            </p>
          )}

          <div className="share-members">
            <p className="share-members-title">
              <Users size={13} strokeWidth={2} /> Devices on this shelf ({members.length})
            </p>
            <ul className="share-member-list">
              {members.map((member) => {
                const self = me !== null && member.deviceId === me;
                const pending = confirmDevice === member.deviceId;
                const editing = renamingDevice === member.deviceId;
                const roles = roleOptionsFor(member);
                return (
                  <li key={member.deviceId} className="share-member">
                    {/* Line 1 is WHO the device is, and it owns the full width:
                        the name used to render as "Lin…" because a role control,
                        a recovery toggle and two buttons were sharing the row. */}
                    <div className="share-member-body">
                      {editing ? (
                        <input
                          className="share-name-input"
                          type="text"
                          value={nameDraft}
                          maxLength={48}
                          autoFocus
                          aria-label="Device name"
                          onChange={(event) => setNameDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void handleRename(member.deviceId);
                            if (event.key === "Escape") setRenamingDevice(null);
                          }}
                        />
                      ) : (
                        <span className="share-member-id">
                          {/* The name is the label; the id stays reachable in the
                              tooltip, because it is what a log line or a second
                              device's screen will say if the name is ambiguous. */}
                          <span className="share-member-name" title={member.deviceId}>
                            {member.name ?? (self ? "This device" : shortId(member.deviceId))}
                          </span>
                          {self && <span className="share-badge share-badge--self">you</span>}
                          {member.name === undefined && !self && (
                            <span className="share-member-unnamed" title={member.deviceId}>
                              unnamed
                            </span>
                          )}
                        </span>
                      )}
                    </div>

                    {/* Line 2 is WHAT IT MAY DO (left) and WHAT YOU MAY DO (right),
                        in that order on every row, so the eye finds them. */}
                    <div className="share-member-meta">
                      <span className="share-badges">
                        {canSetRole(member) ? (
                          <select
                            className="share-role-select"
                            aria-label={`Role for ${member.name ?? shortId(member.deviceId)}`}
                            value={member.role}
                            disabled={busyDevice === member.deviceId}
                            onChange={(event) =>
                              void handleRole(
                                member.deviceId,
                                event.target.value as "manager" | "writer" | "reader",
                                member.recovery,
                              )
                            }
                          >
                            {roles.map((role) => (
                              <option key={role} value={role}>
                                {role}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className={`share-badge share-badge--${member.role}`}>
                            {member.role}
                          </span>
                        )}
                        {canSetRecovery(member) ? (
                          <label className="share-badge share-badge--recovery share-recovery-toggle">
                            <input
                              type="checkbox"
                              checked={member.recovery === true}
                              disabled={busyDevice === member.deviceId}
                              onChange={(event) => {
                                // `canSetRecovery` already excludes the owner row;
                                // this is the type narrowing of that fact.
                                if (member.role === "owner") return;
                                void handleRole(member.deviceId, member.role, event.target.checked);
                              }}
                            />
                            recovery
                          </label>
                        ) : (
                          member.recovery === true && (
                            <span
                              className="share-badge share-badge--recovery"
                              title="May authorise a restore"
                            >
                              recovery
                            </span>
                          )
                        )}
                        {online.has(member.deviceId) && (
                          <span className="share-badge share-badge--online">online</span>
                        )}
                      </span>

                      {editing ? (
                        <div className="share-member-actions">
                          <button
                            className="btn-ghost share-action"
                            type="button"
                            onClick={() => setRenamingDevice(null)}
                          >
                            Cancel
                          </button>
                          <button
                            className="btn-primary share-action"
                            type="button"
                            disabled={savingName === member.deviceId}
                            onClick={() => void handleRename(member.deviceId)}
                          >
                            {savingName === member.deviceId ? "Saving…" : "Save"}
                          </button>
                        </div>
                      ) : (
                        (canRename(member) || canRemove(member)) && (
                          <div className="share-member-actions">
                            {canRename(member) && (
                              <button
                                className="btn-ghost share-action"
                                type="button"
                                onClick={() => {
                                  setNameDraft(member.name ?? "");
                                  setRenamingDevice(member.deviceId);
                                  setRenameNotice("");
                                  setError("");
                                }}
                              >
                                Rename…
                              </button>
                            )}
                            {canRemove(member) &&
                              (pending ? (
                                <>
                                  <button
                                    className="btn-ghost share-action"
                                    type="button"
                                    onClick={() => setConfirmDevice(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    className="btn-ghost share-action share-danger"
                                    type="button"
                                    disabled={busyDevice === member.deviceId}
                                    onClick={() => void handleRevoke(member.deviceId)}
                                  >
                                    {busyDevice === member.deviceId ? "Removing…" : "Remove"}
                                  </button>
                                </>
                              ) : (
                                <button
                                  className="btn-ghost share-action share-danger"
                                  type="button"
                                  onClick={() => {
                                    setConfirmDevice(member.deviceId);
                                    setError("");
                                  }}
                                >
                                  Remove…
                                </button>
                              ))}
                          </div>
                        )
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            {renameNotice !== "" && (
              <p className="field-hint" role="status">
                {renameNotice}
              </p>
            )}

            {confirmDevice !== null && (
              <p className="share-warning" role="alert">
                {isOwner
                  ? "Removing a device changes the shelf key. Every device — including this one — must re-pair with the new code, and the removed device keeps the copy it already has."
                  : "This takes the device off the list, but it does NOT change the shelf key: that device can still read this shelf and still counts nowhere until the owner re-keys it. Ask the owner to re-key if you need it cut off."}
              </p>
            )}

            {/*
              A device that is not on the roster reads and writes its own copy but
              is invisible to everyone else: "synced" and nothing shared. Saying so
              here is the only place the user can learn it, because the failure is
              an absence, not an error.
            */}
            {me !== null && !orphaned && !members.some((member) => member.deviceId === me) && (
              <p className="field-hint" role="status">
                This device is not on this shelf's roster yet, so changes it makes do not reach
                the other devices. The owner's device has to accept it — or re-send the invite.
              </p>
            )}
          </div>

          {/* §8.3's backup, from the shelf it belongs to. Any device may
              export its own copy — the file re-roots on import, so it carries
              no authority that could be abused, and for an ORPHANED shelf this
              is the only way the data leaves this browser at all. */}
          <div className="share-members">
            <p className="share-members-title">
              <HardDriveDownload size={13} strokeWidth={2} /> Backup
            </p>
            {restoreOpen ? (
              <RestoreBackupPanel
                roomId={roomId}
                roomName={roomName}
                mayRestore={info?.mayRestore ?? false}
                onCancel={() => setRestoreOpen(false)}
              />
            ) : !exportOpen ? (
              <>
                <p className="field-hint">
                  Save an encrypted copy of this shelf — its rows and photos. It does not
                  contain this device&apos;s identity or the room key: loading it elsewhere
                  creates a NEW shelf, owned by that device, that the other devices here
                  cannot see.
                </p>
                {orphaned && (
                  <p className="field-hint">
                    This shelf cannot be managed from this browser any more. A backup is the
                    only way to carry its items and photos to a shelf you can manage.
                  </p>
                )}
                <div className="share-leave-actions">
                  <button
                    className="btn-ghost"
                    type="button"
                    onClick={() => {
                      setExportOpen(true);
                      setExportWarnings(null);
                      setExportError("");
                    }}
                  >
                    Export a backup…
                  </button>
                  {/* Restoring needs the shelf's own key to sign the reset, and an
                      orphaned shelf has no device here that can — so the button is
                      absent rather than offered and refused. */}
                  {!orphaned && (
                    <button
                      className="btn-ghost"
                      type="button"
                      onClick={() => setRestoreOpen(true)}
                    >
                      Restore into this shelf…
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <label className="field-label" htmlFor="export-password">
                  Password
                </label>
                <input
                  id="export-password"
                  className="field-input"
                  type="password"
                  autoComplete="new-password"
                  value={exportPassword}
                  onChange={(event) => setExportPassword(event.currentTarget.value)}
                />
                <label className="field-label" htmlFor="export-confirm">
                  Repeat it
                </label>
                <input
                  id="export-confirm"
                  className="field-input"
                  type="password"
                  autoComplete="new-password"
                  value={exportConfirm}
                  onChange={(event) => setExportConfirm(event.currentTarget.value)}
                />
                <p className="field-hint">
                  There is no password reset. Without this password the file cannot be opened,
                  by anyone — so keep it somewhere you trust, separately from the file.
                </p>
                {exportWarnings !== null && (
                  <div className="share-callout" role="status">
                    <HardDriveDownload size={16} strokeWidth={2} />
                    <div>
                      <p className="share-callout-title">Saved.</p>
                      <p className="share-callout-detail">
                        {exportWarnings.length === 0
                          ? "Every item and photo in this shelf is in the file."
                          : exportWarnings.join(" ")}
                      </p>
                    </div>
                  </div>
                )}
                {exportError && (
                  <p className="field-error" role="alert">
                    {exportError}
                  </p>
                )}
                <div className="share-leave-actions">
                  <button
                    className="btn-ghost"
                    type="button"
                    disabled={exporting}
                    onClick={() => {
                      setExportOpen(false);
                      setExportPassword("");
                      setExportConfirm("");
                      setExportError("");
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    className="btn-primary"
                    type="button"
                    disabled={exporting}
                    onClick={() => void handleExport()}
                  >
                    {exporting ? "Sealing…" : "Export"}
                  </button>
                </div>
              </>
            )}
          </div>

          {info !== null && me !== null && !isOwner && (
            <div className="share-leave">
              {confirmLeave ? (
                <>
                  <p className="share-warning" role="alert">
                    Leaving deletes this shelf's copy from this device, including items and
                    media. Other devices keep their copies.
                    {orphaned &&
                      " Nothing on this device can manage this shelf again, so this is the only way to remove it."}
                  </p>
                  <div className="share-leave-actions">
                    <button
                      className="btn-ghost"
                      type="button"
                      onClick={() => setConfirmLeave(false)}
                      disabled={leaving}
                    >
                      Cancel
                    </button>
                    <button
                      className="btn-primary share-danger-solid"
                      type="button"
                      onClick={() => void handleLeave()}
                      disabled={leaving}
                    >
                      {leaving ? "Leaving…" : "Leave shelf"}
                    </button>
                  </div>
                </>
              ) : (
                <button
                  className="btn-ghost share-danger"
                  type="button"
                  onClick={() => setConfirmLeave(true)}
                >
                  Leave this shelf…
                </button>
              )}
            </div>
          )}

          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="dialog-footer">
          <button className="btn-ghost" onClick={onClose} type="button">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** A device id is a full UUID; eight characters is enough to tell two apart. */
function shortId(deviceId: string): string {
  return deviceId.length > 12 ? deviceId.slice(0, 8) : deviceId;
}

// `statusLabel` used to live here and printed "connected"/"offline" with no
// code. It is `syncErrors.ts` now: one vocabulary for the badge, the tooltip
// and the sentence, so the dialog cannot say "offline" while the pill says
// "Can't reach the relay (1006)".
