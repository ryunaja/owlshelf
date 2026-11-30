/**
 * ImportBackupDialog.tsx — load a `.owlshelf.zip` as a NEW shelf (step 7a).
 *
 * The copy here is part of the contract, not decoration:
 *
 *  - It is a **load**, not a merge. The archive becomes a new shelf owned by
 *    THIS device; it is not the shelf in the file, and the other devices on
 *    that shelf will not see it until it is shared. Calling that a "restore"
 *    without saying so would be the kind of half-truth the plan exists to
 *    avoid (§4.7's ghost state, reached by the intended path).
 *  - The password cannot be recovered. The archive is sealed with it, and there
 *    is no reset path — a password hint is the only help there can ever be.
 *  - A gap in the media is REPORTED. The import can succeed with missing
 *    photos; saying which hashes are absent is the difference between a
 *    working shelf and a silent hole.
 *
 * The bytes are read here (a tab owns its file input), and the WRITE goes
 * through the worker — §5 has one writer, and the import signs a new epoch.
 */

import { useRef, useState } from "react";
import { Upload, X } from "lucide-react";
import { backup } from "@/lib/hooks";
import type { BackupImportReply } from "@/lib/worker/protocol";

export interface ImportBackupDialogProps {
  open: boolean;
  onClose: () => void;
  /** The new room's id, so the caller can select it or announce it. */
  onImported?: (result: BackupImportReply) => void;
}

export function ImportBackupDialog({ open, onClose, onImported }: ImportBackupDialogProps) {
  if (!open) return null;
  return <ImportBackupForm onClose={onClose} onImported={onImported} />;
}

function ImportBackupForm({ onClose, onImported }: Omit<ImportBackupDialogProps, "open">) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<BackupImportReply | null>(null);

  const submit = async () => {
    if (!file) {
      setError("Choose the backup file first.");
      return;
    }
    if (password.length === 0) {
      setError("Enter the password you set when the backup was made.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const imported = await backup.load(bytes, password, name.trim() || undefined);
      setResult(imported);
      onImported?.(imported);
      // The password has done its job; keeping it in state would leave the
      // only secret in the room sitting in a component for the rest of the
      // session.
      setPassword("");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "That file could not be loaded. Nothing on this device was changed.",
      );
    } finally {
      setBusy(false);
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
        aria-labelledby="import-backup-title"
        style={{ maxWidth: 480 }}
      >
        <div className="dialog-header">
          <div>
            <h2 id="import-backup-title" className="dialog-title">
              Load a backup
            </h2>
            <p className="dialog-subtitle">
              {result
                ? "The shelf is on this device."
                : "A `.owlshelf.zip` file becomes a new shelf here."}
            </p>
          </div>
          <button className="dialog-close" onClick={onClose} aria-label="Close">
            <X size={18} strokeWidth={2} />
          </button>
        </div>

        <div className="dialog-divider" />

        {result ? (
          <div className="dialog-body">
            <p className="field-hint">
              <strong>{result.name}</strong> is now a shelf on this device, owned by this
              device. It is a COPY: devices still on the original shelf will not see it, and
              edits here do not reach them. Share it from its card when you are ready.
            </p>
            {result.provenance.ownerDeviceId && (
              <p className="field-hint">
                The backup says it came from a shelf owned by device{" "}
                {shortId(result.provenance.ownerDeviceId)}. That is provenance, not authority —
                this copy is yours.
              </p>
            )}
            {result.missingMedia.length > 0 && (
              <p className="field-error" role="alert">
                {result.missingMedia.length === 1
                  ? "One file the shelf references was not in the backup, so its photo is missing."
                  : `${result.missingMedia.length} files the shelf references were not in the backup, so those photos are missing.`}{" "}
                The rest of the shelf is intact.
              </p>
            )}
            <p className="field-hint">
              {result.rowCount} {result.rowCount === 1 ? "row" : "rows"}
              {result.fileCount > 0 ? `, ${result.fileCount} media ${result.fileCount === 1 ? "file" : "files"}` : ""}.
            </p>
          </div>
        ) : (
          <div className="dialog-body">
            <label className="field-label" htmlFor="backup-file">
              Backup file
            </label>
            <input
              id="backup-file"
              ref={fileInput}
              className="field-input"
              type="file"
              accept=".zip,application/zip,application/x-zip-compressed"
              onChange={(event) => {
                setFile(event.currentTarget.files?.[0] ?? null);
                setError("");
              }}
            />

            <label className="field-label" htmlFor="backup-password">
              Password
            </label>
            <input
              id="backup-password"
              className="field-input"
              type="password"
              autoComplete="off"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <p className="field-hint">
              The password you chose when the backup was made. There is no recovery: without
              it, nobody — including us — can open the file.
            </p>

            <label className="field-label" htmlFor="backup-name">
              Name on this device <span className="field-hint">(optional)</span>
            </label>
            <input
              id="backup-name"
              className="field-input"
              placeholder="Use the name in the backup"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />

            <p className="field-hint">
              Loading a backup makes a new shelf. It does not merge with, or replace, a shelf
              that is already on this device.
            </p>

            {error && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        <div className="dialog-footer">
          {result ? (
            <>
              <button className="btn-ghost" onClick={onClose} type="button">
                Done
              </button>
              <button
                className="btn-primary"
                type="button"
                onClick={() => {
                  setResult(null);
                  setFile(null);
                  setName("");
                  setError("");
                  if (fileInput.current) fileInput.current.value = "";
                }}
              >
                Load another
              </button>
            </>
          ) : (
            <>
              <button className="btn-ghost" onClick={onClose} type="button" disabled={busy}>
                Cancel
              </button>
              <button className="btn-primary" onClick={() => void submit()} type="button" disabled={busy}>
                {busy ? (
                  "Opening…"
                ) : (
                  <>
                    <Upload size={14} strokeWidth={2} /> Load backup
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** A device id is a full UUID; eight characters is enough to tell two apart. */
function shortId(deviceId: string): string {
  return deviceId.length > 12 ? deviceId.slice(0, 8) : deviceId;
}
