import { useState } from "react";
import { Plus, LogIn, HardDriveDownload, Users } from "lucide-react";
import { useProfiles, useRooms } from "@/lib/hooks";
import type { Profile } from "@/types/item";
import { cn } from "@/lib/utils";
import logoImg from "@/assets/logo.png";
import { TypewriterBrand } from "@/components/layout/TypewriterBrand";
import { AddProfileDialog } from "@/components/layout/AddProfileDialog";
import { LegacyDataNotice } from "@/components/layout/LegacyDataNotice";
import { JoinRoomDialog } from "@/components/rooms/JoinRoomDialog";
import { ImportBackupDialog } from "@/components/rooms/ImportBackupDialog";
import { RoomSyncPill } from "@/components/rooms/SyncStatusPill";

interface ProfileSelectPageProps {
  onSelect: (profile: Profile) => void;
  /** An invite that arrived by scanning a code or by pasting a link. */
  invite?: string | null;
  /** Called once the dialog holds it, so closing does not reopen it. */
  onInviteConsumed?: () => void;
}

export function ProfileSelectPage({ onSelect, invite, onInviteConsumed }: ProfileSelectPageProps) {
  const { profiles, loading, error, addProfile, reload } = useProfiles();
  // Rooms are read separately from profiles: `memberCount` is what tells a card
  // it is a shared shelf, and it lives on the room record, not the profile row.
  const { rooms } = useRooms();
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [joinDialogOpen, setJoinDialogOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  // An invite opens the dialog without an effect: the page is open because the
  // user opened it (local state) or because a link handed it an invite (prop).
  // Closing clears the invite through `onInviteConsumed`, so the dialog cannot
  // spring back open on the next render.
  const showJoinDialog = joinDialogOpen || invite != null;

  const shared = new Map(
    rooms
      .filter((room) => room.memberCount > 1)
      .map((room) => [room.roomId, room.memberCount] as const),
  );

  return (
    <div className="profile-select-page">
      <div className="profile-select-inner">
        {/* Header */}
        <div className="profile-select-header">
          <div style={{ marginBottom: '1.5rem' }}>
            <TypewriterBrand text="Owlshelf" />
          </div>
          <div className="app-logo-block">
            <img src={logoImg} alt="Owlshelf Logo" className="app-logo-img" />
          </div>
          <p className="profile-select-sub">
            Choose a profile to continue
          </p>
        </div>

        {/* Profile cards */}
        <div className="profile-cards">
          {loading ? (
            <>
              <div className="profile-card profile-card--skeleton" />
              <div className="profile-card profile-card--skeleton" />
            </>
          ) : profiles.length === 0 && !error ? (
            /* First-run empty state: prod installs start with no demo
               data, so the user must be able to create profile #1 here. */
            <div
              id="profile-empty-state"
              className="profile-card"
              style={{
                gridColumn: "1 / -1",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "12px",
                padding: "2.5rem 2rem",
                textAlign: "center",
              }}
            >
              <span style={{ fontSize: "2.5rem" }}>🦉</span>
              <div>
                <p className="profile-card-name" style={{ marginBottom: 4 }}>
                  No profiles yet
                </p>
                <p className="profile-card-type">
                  Create your first profile to start building your shelf
                </p>
              </div>
              <button
                id="btn-add-profile"
                className="btn-primary"
                onClick={() => setAddDialogOpen(true)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Plus size={16} strokeWidth={2} />
                  Create Profile
                </span>
              </button>
              <button
                id="btn-join-shelf-empty"
                className="btn-ghost"
                onClick={() => setJoinDialogOpen(true)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <LogIn size={15} strokeWidth={2} />
                  Join a shared shelf
                </span>
              </button>
              <button
                id="btn-import-backup-empty"
                className="btn-ghost"
                onClick={() => setImportDialogOpen(true)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <HardDriveDownload size={15} strokeWidth={2} />
                  Load a backup
                </span>
              </button>
            </div>
          ) : (
            profiles.map((profile) => (
              <button
                key={profile.id}
                id={`profile-${profile.id}`}
                className={cn(
                  "profile-card",
                  profile.type === "personal"
                    ? "profile-card--personal"
                    : "profile-card--business"
                )}
                onClick={() => onSelect(profile)}
              >
                <span className="profile-card-emoji">{profile.avatarEmoji}</span>
                <div>
                  <p className="profile-card-name">{profile.name}</p>
                  <p className="profile-card-type">
                    {profile.type === "personal"
                      ? "Personal collection"
                      : "Business inventory"}
                  </p>
                  {shared.has(profile.id) && (
                    <p className="profile-card-share">
                      <Users size={11} strokeWidth={2.4} /> Shared with{" "}
                      {(shared.get(profile.id) ?? 1) - 1} other{" "}
                      {(shared.get(profile.id) ?? 2) === 2 ? "device" : "devices"}
                    </p>
                  )}
                  {/*
                    The shelf's health at a glance. Compact form shows the dot
                    and the close code, so a user who reports "it stopped" has a
                    number to report — and the tooltip carries the sentence.
                  */}
                  <span className="profile-card-sync">
                    <RoomSyncPill roomId={profile.id} compact />
                  </span>
                </div>
                <span className="profile-card-arrow">→</span>
              </button>
            ))
          )}

          {/* Create Profile — persistent entry point: profiles are rooms,
              so another can be created at any time, not just at first run. */}
          {!loading && !error && profiles.length > 0 && (
            <button
              id="btn-add-profile"
              className="profile-card"
              style={{
                borderStyle: "dashed",
                borderColor: "var(--border-dashed)",
                background: "transparent",
                boxShadow: "none",
              }}
              onClick={() => setAddDialogOpen(true)}
            >
              <span
                className="profile-card-emoji"
                style={{ fontSize: 24, color: "var(--text-muted)", lineHeight: 1 }}
              >
                <Plus size={22} strokeWidth={1.5} />
              </span>
              <div>
                <p className="profile-card-name">Create Profile</p>
                <p className="profile-card-type">
                  Set up another shelf on this device
                </p>
              </div>
            </button>
          )}

          {/* Join a shelf — the other way a room appears on a device. Kept
              beside "Create" because the two are the same decision at first
              run: is this shelf mine, or was it shared with me? */}
          {!loading && !error && profiles.length > 0 && (
            <button
              id="btn-join-shelf"
              className="profile-card"
              style={{
                borderStyle: "dashed",
                borderColor: "var(--border-dashed)",
                background: "transparent",
                boxShadow: "none",
              }}
              onClick={() => setJoinDialogOpen(true)}
            >
              <span
                className="profile-card-emoji"
                style={{ fontSize: 24, color: "var(--text-muted)", lineHeight: 1 }}
              >
                <LogIn size={22} strokeWidth={1.5} />
              </span>
              <div>
                <p className="profile-card-name">Join a shelf</p>
                <p className="profile-card-type">Paste an invite from another device</p>
              </div>
            </button>
          )}

          {/* The third way a room appears: from a backup file and no peer at
              all (§8.3's QR-less path). Kept beside Create/Join because it is
              the same first-run decision — is this shelf mine, shared with me,
              or carried here in a file? */}
          {!loading && !error && profiles.length > 0 && (
            <button
              id="btn-import-backup"
              className="profile-card"
              style={{
                borderStyle: "dashed",
                borderColor: "var(--border-dashed)",
                background: "transparent",
                boxShadow: "none",
              }}
              onClick={() => setImportDialogOpen(true)}
            >
              <span
                className="profile-card-emoji"
                style={{ fontSize: 24, color: "var(--text-muted)", lineHeight: 1 }}
              >
                <HardDriveDownload size={22} strokeWidth={1.5} />
              </span>
              <div>
                <p className="profile-card-name">Load a backup</p>
                <p className="profile-card-type">Open a .owlshelf.zip file on this device</p>
              </div>
            </button>
          )}
        </div>

        {error && (
          <div
            id="db-open-error"
            role="alert"
            style={{
              marginTop: 16,
              padding: "14px 16px",
              border: "1px solid var(--danger)",
              borderRadius: 10,
              background: "rgba(220, 38, 38, 0.06)",
              textAlign: "left",
              maxWidth: 520,
            }}
          >
            <p style={{ fontWeight: 600, marginBottom: 4 }}>
              Couldn't open your shelf
            </p>
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 8 }}>
              Your data is still on this device. Retrying opens it again —
              nothing is deleted.
            </p>
            <p
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                marginBottom: 10,
                wordBreak: "break-word",
              }}
            >
              {error.message}
            </p>
            <button
              id="btn-retry-open"
              className="btn-primary"
              onClick={() => void reload()}
              disabled={loading}
            >
              {loading ? "Retrying…" : "Retry"}
            </button>
          </div>
        )}

        <p className="profile-select-foot">
          Profiles are stored locally on this device
        </p>
      </div>

      {/* Create Profile (first-run / empty state) */}
      <AddProfileDialog
        open={addDialogOpen}
        onClose={() => setAddDialogOpen(false)}
        onSave={addProfile}
      />

      <JoinRoomDialog
        // Remounts when the invite changes, so the form's initial text is the
        // invite that just arrived even if the dialog was already open.
        key={invite ?? "manual"}
        open={showJoinDialog}
        initialText={invite ?? undefined}
        onClose={() => {
          setJoinDialogOpen(false);
          onInviteConsumed?.();
        }}
      />

      <ImportBackupDialog
        open={importDialogOpen}
        onClose={() => setImportDialogOpen(false)}
      />

      {/* The legacy database is DISCLOSED, never migrated (2026-11-24). One
          dialog, once, with a JSON dump behind it; suppressed while a create,
          join or load form owns the screen, because a first run must have one
          prompt. */}
      <LegacyDataNotice suppressed={addDialogOpen || joinDialogOpen || importDialogOpen} />
    </div>
  );
}
