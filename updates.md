# Updates

## 0.1.17

3rd December, 2026

### New features

- Take a full backup and keep earlier history.\
  Use `Take a Full Backup of This Vault` to save all eligible files again, including unchanged files. The completed backup becomes the starting point for subsequent differential backups. A full backup can use more space and take longer to save or upload. Use `Restore from Backup` → `Full backup` to restore the completed run.
- Keep both edits during lightweight synchronisation.\
  Choose `Keep Both` in `Sync Remote Backup (Review Changes)`, or run `Sync Remote Backup (Keep Both)` to skip file selection. DiffZip keeps the shared edit at the original path and saves a dated copy of the local edit in both the vault and the backup. The command without file selection holds deletions for review.

### Fixed

- The progress bar now advances as DiffZip checks vault files in both sync workflows. Sync without file selection shows completed and total file counts while verifying, pulling, and pushing. The push count advances when the backup catalogue includes the new ZIP.

### Improved

- The automatic sync result lists files by name and groups confirmed remote deletions separately. Use `Apply Remote Deletions` to confirm deleting the listed local files whose contents still match the last shared version.

- Backup preparation can continue while the preceding ZIP is saved, and progress updates during file checks.
- Restoring files skips the active local backup catalogue when it would otherwise be overwritten. On S3-compatible storage, conditional writes protect the catalogue from stale updates.
- Updated dependencies and added guides for [backup and restore](docs/backup-and-restore-guide.md) and [lightweight synchronisation](docs/lightweight-sync-guide.md).

### Restore points

A restore point can still reference ZIPs created before a full backup. Keep the catalogue and the ZIPs referenced by the restore point you intend to use.

## 0.1.15

4th November, 2026

### Fixed

- The restore revision selector now uses Obsidian's standard spacing, title, and Close control, and keeps its search field and action buttons inside mobile safe areas in portrait and landscape, including when the keyboard is shown.
- Search inputs and revision controls now fit within the available space without horizontal overflow.

### Miscellaneous

- Updated dependencies.

## 0.1.12

### Maintenance

- Updated the source and build tooling to meet the current Obsidian Community Review requirements.
- Refreshed transitive development dependencies to use patched releases.
- This release does not change DiffZip's behaviour.

## 0.1.11

### Interface

#### Fixed

- Footer action buttons now leave enough space for Obsidian's keyboard focus ring, keeping it visible inside restore, selective-sync, and backup-progress dialogs (PR 22). Thank you to @stge4code for the contribution!

## 0.1.10

### Fixed

- `All and delete extra` now restores the selected files successfully before deleting local files represented by the selected deletion records.
- Restore-point decisions now use the state of the selected historical revision, including files deleted or recreated later.
- Missing archives, missing ZIP entries, unreadable archives, Vault write failures, and deletion failures are now reported instead of being treated as successful restoration.
- The legacy folder restore skips deletion records and restores the available file revisions.

### Improved

- A restore that will delete local files now uses an explicit `Restore and Delete Confirmation` title and `Restore and delete` action, with `Cancel` as the default.
- Restore planning and execution use separate screen wake-lock leases, so reviewing the confirmation does not keep the screen awake.

## 0.1.9

### New features

- Backup, restore, and selective-sync operations now request a best-effort screen wake lock on supported devices. The request is released when the operation completes, is cancelled, or fails.

### Improved

- Restore completion now waits for every selected archive file to finish writing before completion is reported and the screen wake lock is released.
