# Lightweight Synchronisation Guide

DiffZip provides two commands to keep both versions when a note has conflicting edits across devices. Both devices must use the same backup destination, either an S3-compatible bucket that supports conditional writes or `Anywhere (Desktop only)` with a shared folder. See [the README settings section](../README.md#settings) for destination settings and [Using an S3-compatible bucket](backup-and-restore-guide.md#using-an-s3-compatible-bucket) for S3 header requirements.

Use one Obsidian window at a time for backups and sync against a shared folder. For concurrent backups or sync against the same S3 bucket, use the updated DiffZip build on each device. DiffZip updates the catalogue after each saved ZIP. If another device updates it during your sync, open sync again to work from the latest catalogue.

The examples in this guide use actual Obsidian captures with fictional note content.

## Review changes before syncing

1. Run `Sync Remote Backup (Review Changes)` from the Obsidian command palette.
2. Wait for the `Selective Sync Remote` dialogue to open.
3. On a row marked `Conflict`, choose `Keep Both` (the double-square icon), or press `Sync and Keep Both` to select `Keep Both` for all conflict rows.
4. Review the selection on every row before pressing `Apply`, because `Sync and Keep Both` also applies the usual default actions to other rows.

![Selective Sync Remote dialogue showing Keep Both selected on a Conflict row for Meeting notes.md before Apply](images/lightweight-sync/selective-keep-both.png)

## Skip file selection

1. Run `Sync Remote Backup (Keep Both)` from the Obsidian command palette. DiffZip opens the `Sync via Differential ZIP` progress dialogue.
2. Wait for the run to complete and check the summary before closing the dialogue.

DiffZip remembers the last matching contents per vault and destination. It synchronises one-sided changes, preserves both edits when both sides change or when files at the same path have different contents and no saved common version, and holds deletions for review.

![Sync via Differential ZIP progress dialogue showing Sync completed. Pulled 0, pushed 1. and Conflict copies: Meeting notes (conflict 2026-12-02).md](images/lightweight-sync/automatic-result.png)

The summary shows `Pulled 0, pushed 1` because `Pulled` counts ordinary downloads and `pushed` counts published uploads, including the conflict copy. Check `Conflict copies` for the paths of preserved device edits.

## Resulting files

In both flows, `Meeting notes.md` keeps the shared edit (10:00), and `Meeting notes (conflict 2026-12-02).md` holds the device edit (11:30). DiffZip saves the dated copy beside the original note and publishes it to the same backup so another device can retrieve it. The date comes from the local file's modification date in UTC.

![Obsidian workspace showing Meeting notes.md with the 10:00 shared edit beside Meeting notes (conflict 2026-12-02).md with the 11:30 device edit](images/lightweight-sync/kept-versions.png)
