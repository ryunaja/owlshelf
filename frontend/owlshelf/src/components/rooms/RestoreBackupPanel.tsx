/**
 * RestoreBackupPanel.tsx — put a backup back INTO the shelf it came from (7a).
 *
 * This is the other half of the load path, and the two are not the same
 * operation, so the copy must not let them blur together:
 *
 *  - A **load** (`ImportBackupDialog`) makes a NEW shelf: this device owns it,
 *    the other devices on the original shelf never see it.
 *  - A **restore** writes the archive's rows back into a shelf that is already
 *    here, so every device that can reach this shelf converges on the backup.
 *    It is the only way to put a shelf back after a bad edit reached the peers.
 *
 * What a restore is NOT, and the sentence the panel has to say out loud: it is a
 * **high-water mark, not a time machine** (`docs/archive/owlshelf-code-vs-plan.md` §5.7).
 * The archived rows are re-materialised with FRESH clocks, and live rows the
 * archive lacks get explicit tombstones — so anything done after the backup was
 * taken is discarded on every device, deliberately, because "keep the newer
 * rows" is how a restore silently undoes itself. "Restored to the backup from
 * <date>" is the honest phrasing; "restored" alone invites the user to expect
 * their last hour of work to be waiting somewhere.
 *
 * Authority is checked twice on purpose: here, so a writer is told up front
 * instead of after choosing a file and typing a password; and in the worker,
 * where `mayAuthorizeReset` gates the signature and is the only answer that
 * counts. The panel's opinion is a courtesy, never a permission.
 */

import { useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { backup } from "@/lib/hooks";
import type { BackupRestoreReply } from "@/lib/worker/protocol";

export interface RestoreBackupPanelProps {
  /** The shelf being restored. The archive must carry this same room id. */
  roomId: string;
  roomName: string;
  /** `mayAuthorizeReset(room, deviceId)` as the tab last read it. */
  mayRestore: boolean;
  onCancel: () => void;
  onRestored?: (result: BackupRestoreReply) => void;
}

export function RestoreBackupPanel({
  roomId,
  roomName,
  mayRestore,
  onCancel,
  onRestored,
}: RestoreBackupPanelProps) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [result, setResult] = useState<BackupRestoreReply | null>(null);

  const submit = async () => {
    if (!file) {
      setError({ code: "no-file", message: "Choose the backup file first." });
      return;
    }
    if (password.length === 0) {
      setError({
        code: "no-password",
        message: "Enter the password you set when the backup was made.",
      });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const restored = await backup.restore(roomId, bytes, password);
      setResult(restored);
      onRestored?.(restored);
      // The password has done its job. The only secret in the room does not
      // need to sit in a component for the rest of the session.
      setPassword("");
      setConfirming(false);
    } catch (cause) {
      setError(describeRestoreFailure(cause));
    } finally {
      setBusy(false);
    }
  };

  if (result !== null) {
    return (
      <>
        <p className="field-hint" role="status">
          <strong>{roomName}</strong> was restored to the backup from{" "}
          {formatDate(result.baselineAt)}. Anything changed after that date was discarded —
          that is what a restore does.
        </p>
        {/* One sentence, and only when it is true: nothing was broadcast. The
            restored rows wait in the outbox, and the `reset` op is re-served
            from `room.reset` when the device that holds it next talks to a peer
            (`sync.ts`'s `reset-request`), so "they will find out" is now a
            promise the code keeps rather than a hope. */}
        {!result.notified && (
          <p className="field-hint">
            No other device is connected right now. The restored items are queued and will
            reach them the next time they sync, along with the record of who authorised the
            restore.
          </p>
        )}
        {result.missingMedia.length > 0 && (
          <p className="field-error" role="alert">
            {result.missingMedia.length === 1
              ? "One file the backup references was already gone when the backup was made, so that photo is still missing."
              : `${result.missingMedia.length} files the backup references were already gone when it was made, so those photos are still missing.`}{" "}
            The rest of the shelf is intact.
          </p>
        )}
        <p className="field-hint">
          {result.written} {result.written === 1 ? "row" : "rows"} written
          {result.removed > 0
            ? `, ${result.removed} ${result.removed === 1 ? "row" : "rows"} that were not in the backup removed`
            : ""}
          {result.fileCount > 0
            ? `, ${result.fileCount} media ${result.fileCount === 1 ? "file" : "files"}`
            : ""}
          .
        </p>
        <div className="share-leave-actions">
          <button className="btn-primary" onClick={onCancel} type="button">
            Done
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <label className="field-label" htmlFor={`restore-file-${roomId}`}>
        Backup file
      </label>
      <input
        id={`restore-file-${roomId}`}
        ref={fileInput}
        className="field-input"
        type="file"
        accept=".zip,application/zip,application/x-zip-compressed"
        onChange={(event) => {
          setFile(event.currentTarget.files?.[0] ?? null);
          setError(null);
          setConfirming(false);
        }}
      />

      <label className="field-label" htmlFor={`restore-password-${roomId}`}>
        Password
      </label>
      <input
        id={`restore-password-${roomId}`}
        className="field-input"
        type="password"
        autoComplete="off"
        value={password}
        onChange={(event) => {
          setPassword(event.currentTarget.value);
          setConfirming(false);
        }}
      />

      <p className="field-hint">
        The backup has to be of <strong>this</strong> shelf. A backup of a different shelf is
        kept out deliberately: restoring it here would rewrite this shelf's history with
        another one's.
      </p>

      {!mayRestore && (
        <p className="share-warning" role="alert">
          Only the owner — or a device the owner marked as a recovery device — can restore
          this shelf. Ask them to do it, or to mark this device as the recovery device first.
        </p>
      )}

      {confirming && mayRestore && (
        <p className="share-warning" role="alert">
          This replaces what this shelf holds with the contents of the backup, and discards
          changes made after the backup was taken — on this device, and on every other device
          that syncs this shelf. There is no undo.
        </p>
      )}

      {error !== null && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}

      <div className="share-leave-actions">
        <button
          className="btn-ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            // Nothing typed yet means "go away", not "clear two empty fields".
            if (file === null && password.length === 0) {
              onCancel();
              return;
            }
            setFile(null);
            setPassword("");
            setConfirming(false);
            setError(null);
            if (fileInput.current) fileInput.current.value = "";
          }}
        >
          {file === null && password.length === 0 ? "Cancel" : "Clear"}
        </button>
        {confirming ? (
          <>
            <button
              className="btn-ghost"
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep this shelf as it is
            </button>
            <button
              className="btn-primary share-danger-solid"
              type="button"
              disabled={busy}
              onClick={() => void submit()}
            >
              {busy ? "Restoring…" : "Yes, restore this shelf"}
            </button>
          </>
        ) : (
          <button
            className="btn-primary"
            type="button"
            disabled={busy || !mayRestore}
            onClick={() => {
              if (!mayRestore) return;
              if (file === null || password.length === 0) {
                void submit();
                return;
              }
              // Both inputs are in hand; the second click is the confirmation.
              setConfirming(true);
              setError(null);
            }}
          >
            <RotateCcw size={14} strokeWidth={2} /> Restore into this shelf…
          </button>
        )}
      </div>
    </>
  );
}

/**
 * Turn a refusal into a sentence.
 *
 * The codes come from `ExportError` (via the worker's `toWorkerError`), and each
 * one means something different to the user: a wrong password is not a corrupt
 * file, and neither is "you are not allowed to do this". Collapsing them into
 * one "restore failed" sends people looking for the wrong problem.
 */
function describeRestoreFailure(cause: unknown): { code: string; message: string } {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code: unknown }).code)
      : "unknown";
  const message = cause instanceof Error ? cause.message : String(cause);
  switch (code) {
    case "bad-password":
      return { code, message: "That password does not open this file. Nothing was changed." };
    case "authority":
      return {
        code,
        message:
          "This device is not allowed to restore this shelf — only the owner or a recovery device can. Nothing was changed.",
      };
    case "tampered":
    case "truncated":
    case "missing-entry":
    case "unexpected-entry":
      return {
        code,
        message:
          "This file is damaged or was edited after it was made, so it was not applied. Nothing was changed.",
      };
    case "version":
      return {
        code,
        message:
          "This backup was made by a different version of the app and cannot be restored here. Nothing was changed.",
      };
    case "shape":
      return { code, message };
    default:
      return { code, message };
  }
}

/** Local date and time: the reader is deciding whether their work is in there. */
function formatDate(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
