/**
 * LegacyDataNotice.tsx — one dialog, once, about the old app's database.
 *
 * The owner's decision (2026-11-24) was to DROP the legacy migration: the old
 * store is mostly seeded demo data, and carrying it would mean inventing a
 * `condition: number` → v2 mapping for rows nobody edited. The replacement is
 * disclosure, and this component is the whole of it:
 *
 *   "This browser has data from an older version of the app. It can't be
 *    carried over, but you can download it."
 *
 * Three rules this screen keeps:
 *
 *  1. **It never writes or deletes.** The download is a read of `inventoryDB`
 *     (see `legacyNotice.ts`); nothing here touches `owlshelf-db` either, so the
 *     notice can appear even when opening the new database failed.
 *  2. **Dismissal is a preference, not data.** `localStorage` is right for that:
 *     it survives the reload a failed database open would need, and no write to
 *     Dexie has to happen just to remember "the user read a notice".
 *  3. **The bytes stay reachable after dismissal.** The footer link reopens the
 *     dialog, because a dialog a user closed in a hurry must not become the
 *     only moment a copy of their data was ever offered.
 */

import { useEffect, useState } from "react";
import { Download, HardDriveDownload, X } from "lucide-react";
import { detectLegacyInventory, dumpLegacyInventory, type LegacyDetection } from "@/lib/legacyNotice";
import { downloadText } from "@/lib/download";

const DISMISSED_KEY = "owlshelf.legacyNoticeDismissed";

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    // Private modes can throw on access. Treat that as "not dismissed": the
    // notice is a disclosure, and failing closed would hide the data.
    return false;
  }
}

function rememberDismissed(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    /* the notice reappears next load; that is the safe direction */
  }
}

export interface LegacyDataNoticeProps {
  /**
   * Hide while another first-run screen is open. The picker decides; this
   * component never competes with a create/join dialog for the same click.
   */
  suppressed?: boolean;
}

export function LegacyDataNotice({ suppressed = false }: LegacyDataNoticeProps) {
  const [detection, setDetection] = useState<LegacyDetection | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  // Detect AFTER the first paint: this is a read of a foreign database, and a
  // first run must not wait on it to render the picker.
  useEffect(() => {
    let cancelled = false;
    void detectLegacyInventory().then((answer) => {
      if (cancelled) return;
      setDetection(answer);
      if (answer.present && !wasDismissed()) setOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const close = () => {
    rememberDismissed();
    setOpen(false);
    setError("");
  };

  const download = async () => {
    setBusy(true);
    setError("");
    try {
      const dump = await dumpLegacyInventory();
      if (!dump) {
        setError("The old data is no longer readable. Nothing was changed.");
        return;
      }
      downloadText(dump.text, dump.filename, "application/json");
      setDone(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read the old data.");
    } finally {
      setBusy(false);
    }
  };

  const present = detection?.present === true;
  const count = detection?.count ?? 0;

  // The footer link: only once the dialog has been dismissed, and only while
  // the data is really there.
  if (!open) {
    if (!present || !wasDismissed() || suppressed) return null;
    return (
      <p className="field-hint" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn-ghost"
          style={{ padding: "2px 6px", fontSize: "inherit" }}
          onClick={() => {
            setOpen(true);
            setDone(false);
          }}
        >
          <HardDriveDownload size={13} strokeWidth={2} /> Data from an older version is still here — download it
        </button>
      </p>
    );
  }

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onClick={(event) => event.target === event.currentTarget && close()}
    >
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="legacy-title"
        style={{ maxWidth: 480 }}
      >
        <div className="dialog-header">
          <div>
            <h2 id="legacy-title" className="dialog-title">
              Data from an older version
            </h2>
            <p className="dialog-subtitle">
              This browser still has {count === 1 ? "one item" : `${count} items`} saved by a
              previous version of Owlshelf.
            </p>
          </div>
          <button className="dialog-close" onClick={close} aria-label="Close">
            <X size={18} strokeWidth={2} />
          </button>
        </div>

        <div className="dialog-divider" />

        <div className="dialog-body">
          <p className="field-hint">
            It can&apos;t be carried over automatically: the old version stored a different shape
            of data, and most of it was sample content. The old copy is not changed or deleted —
            it stays exactly where it is, and nothing on this shelf uses it.
          </p>
          <p className="field-hint">
            You can download it as a JSON file and keep it. That file is a plain copy, not
            something this app imports back.
          </p>

          {done && (
            <p className="field-hint" role="status">
              Downloaded. The old copy is still on this device.
            </p>
          )}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="dialog-footer">
          <button className="btn-ghost" onClick={close} type="button">
            Not now
          </button>
          <button className="btn-primary" onClick={() => void download()} disabled={busy} type="button">
            <Download size={14} strokeWidth={2} />
            {busy ? "Reading…" : "Download JSON"}
          </button>
        </div>
      </div>
    </div>
  );
}
