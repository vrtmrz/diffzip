# Backup and Restore Guide

For ordinary differential backups, file-tree restore options, and general settings, see [the README](../README.md).

## Take a full backup

1. Run `Take a Full Backup of This Vault` from the Obsidian command palette.
2. Review the confirmation dialogue, which offers `Proceed` and `Cancel for now` with `Cancel for now` set as the default.
3. Choose `Proceed` to save all eligible files in the backup scope again, including unchanged files.

A full backup can use more storage space and take longer to save or upload, so allow enough storage space and time for it to finish. DiffZip maintains the existing backup history and adds the completed run to the catalogue once all of its ZIP files have been saved. The completed run becomes the starting point for subsequent differential backups of those files.

For standard differential backups and `Start backup at launch` options, see [Making backup in the README](../README.md#making-backup).

## Restore a full backup

1. Run `Restore from Backup` from the command palette.
2. Select a completed run under `Full backup`.
3. Optionally enter `Additional prefix` to restore the files into a separate folder.
4. Press `Restore Full Backup` and confirm to restore the files included in that run.

Restoring a full backup uses the current readable catalogue (`backupinfo.md`) to locate and verify the archived generation in that run's ZIP files. Keep both `backupinfo.md` and the relevant ZIP files together at the backup destination for a restore.

To recover a later differential change, use `Restore point` or choose a file revision in the file list. See [Restore files in the README](../README.md#restore-files) for restore modes and revision selection.

## ZIP files and the catalogue

- Written ZIP file names include the backup timestamp, a unique run identifier, and the batch number.
- Each ZIP contains a copy of the updated catalogue. If the ZIP already has a top-level file or folder named `backupinfo.md`, the embedded catalogue uses an alternate name such as `diffzip-backupinfo-1.md`.
- History entries from a full run share `fullBackupId`, and regular differential revisions carry no `fullBackupId` field.

For the YAML layout and historical example of `backupinfo.md`, see [What is `backupinfo.md`? in the README](../README.md#what-is-backupinfomd).

## Using an S3-compatible bucket

An S3-compatible destination used for backups or lightweight synchronisation must support conditional object writes.

- When using the standard HTTP handler, expose the `ETag` response header in the bucket's CORS settings and allow the `If-Match` and `If-None-Match` request headers. DiffZip uses them to detect when another writer has changed the catalogue.

For S3 connection fields and destination settings, see [Settings in the README](../README.md#settings).

## Using a local backup folder

Use one Obsidian window at a time to update each local backup folder. This applies to both `Inside the vault` and `Anywhere (Desktop only)`. For backups or sync from multiple devices at the same time, use a shared S3-compatible bucket that supports conditional writes.
