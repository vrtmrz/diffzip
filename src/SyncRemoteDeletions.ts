import type { UiInteractions } from "@vrtmrz/obsidian-plugin-kit/ui";
import type { App, TFile } from "obsidian";
import type { PreservingSyncHold, PreservingSyncRemoteDeletion } from "./PreservingSync.ts";
import type { StorageAccessor } from "./StorageAccessor/StorageAccessor.ts";
import { checkSyncCancellation, createSyncVault } from "./SyncVault.ts";
import { computeDigest } from "./util.ts";

export type SyncReviewItem = { path: string; reason: string };
export type SyncDeletionResult = {
    deleted: readonly string[];
    needsReview: readonly SyncReviewItem[];
};
export type SyncDeletionReview = {
    deletedInBackup: readonly string[];
    needsReview: readonly SyncReviewItem[];
    applyRemoteDeletions: (signal: AbortSignal) => Promise<SyncDeletionResult | undefined>;
};

const reviewReasons: Record<Exclude<PreservingSyncHold["reason"], "remote-deletion">, string> = {
    "unavailable": "Backup information is incomplete.",
    "missing-from-backup": "File is missing from the backup catalogue.",
    "missing-from-vault": "File is missing from this Vault.",
    "local-edit": "The local file has changed since it last matched the backup.",
    "no-common-version": "There is no previously matching version.",
};

export function compareSyncReviewPaths(left: string, right: string): number {
    const leftName = left.slice(left.lastIndexOf("/") + 1);
    const rightName = right.slice(right.lastIndexOf("/") + 1);
    return leftName.localeCompare(rightName) || left.localeCompare(right);
}

export function createSyncDeletionReview(
    holds: readonly PreservingSyncHold[],
    apply: (candidates: readonly PreservingSyncRemoteDeletion[], signal: AbortSignal) => Promise<SyncDeletionResult | undefined>,
): SyncDeletionReview | undefined {
    if (holds.length === 0) {
        return undefined;
    }
    const needsReview: SyncReviewItem[] = [];
    const candidates: PreservingSyncRemoteDeletion[] = [];
    for (const item of holds) {
        if (item.reason === "remote-deletion") {
            candidates.push(item);
        } else {
            needsReview.push({ path: item.path, reason: reviewReasons[item.reason] });
        }
    }
    candidates.sort((a, b) => compareSyncReviewPaths(a.path, b.path));
    return {
        deletedInBackup: candidates.map(({ path }) => path),
        needsReview,
        applyRemoteDeletions: (signal) => apply(candidates, signal),
    };
}

export async function confirmRemoteDeletions(
    ui: UiInteractions,
    candidates: readonly PreservingSyncRemoteDeletion[],
): Promise<boolean> {
    const count = candidates.length;
    const files = `${count} local ${count === 1 ? "file" : "files"}`;
    const rows = candidates.map(({ path }) =>
        `<li><code>${path.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code></li>`
    );
    const action = await ui.confirmAction({
        title: "Apply Remote Deletions",
        message: `Delete the following ${files} from this Vault?\n\n<ul>\n${rows.join("\n")}\n</ul>`,
        actions: ["delete", "cancel"] as const,
        labels: { delete: `Delete ${files}`, cancel: "Cancel" },
        defaultAction: "cancel",
        actionLayout: "vertical",
    }, "apply-remote-deletions");
    return action === "delete";
}

interface RemoteDeletionContext {
    app: App;
    vault: StorageAccessor;
    includes: (path: string) => boolean;
    verifyBackup: () => Promise<void>;
}

function messageFrom(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

interface LocalDeletionSnapshot {
    path: string;
    file: TFile;
    mtime: number;
    size: number;
}

async function prepareLocalDeletion(
    app: App,
    readLocal: ReturnType<typeof createSyncVault>["readLocal"],
    { path, expectedLocalDigest }: PreservingSyncRemoteDeletion,
): Promise<LocalDeletionSnapshot | null> {
    const file = app.vault.getFileByPath(path);
    const local = await readLocal(path);
    if (local === null) {
        return null;
    }
    if (!file) {
        throw new Error("Obsidian could not access this file for deletion.");
    }
    if (await computeDigest(new Uint8Array(local.data)) !== expectedLocalDigest) {
        throw new Error("The local file changed after sync.");
    }
    return { path, file, mtime: local.mtime, size: local.data.byteLength };
}

async function trashCheckedFile(
    app: App,
    { path, file, mtime, size }: LocalDeletionSnapshot,
    signal: AbortSignal,
): Promise<void> {
    const current = await app.vault.adapter.stat(path);
    if (app.vault.getFileByPath(path) !== file || file.path !== path ||
        current?.type !== "file" || current.mtime !== mtime || current.size !== size) {
        throw new Error("The local file changed after sync.");
    }
    checkSyncCancellation(signal);
    const removed = await app.fileManager.trashFile(file);
    if (removed === false || await app.vault.adapter.stat(path)) {
        throw new Error("Obsidian could not confirm the deletion.");
    }
}

export async function applyRemoteSyncDeletions(
    candidates: readonly PreservingSyncRemoteDeletion[],
    { app, vault, includes, verifyBackup }: RemoteDeletionContext,
    signal: AbortSignal,
): Promise<SyncDeletionResult> {
    const deleted: string[] = [];
    const needsReview: SyncReviewItem[] = [];
    const { readLocal } = createSyncVault(app, vault);
    for (const [index, candidate] of candidates.entries()) {
        if (signal.aborted) {
            break;
        }
        if (!includes(candidate.path)) {
            needsReview.push({ path: candidate.path, reason: "File is outside the current sync scope." });
            continue;
        }
        try {
            const snapshot = await prepareLocalDeletion(app, readLocal, candidate);
            if (!snapshot) {
                continue;
            }
            checkSyncCancellation(signal);
            try {
                await verifyBackup();
            } catch (error) {
                const reason = messageFrom(error);
                return { deleted, needsReview: [
                    ...needsReview,
                    ...candidates.slice(index).map(({ path }) => ({ path, reason })),
                ] };
            }
            await trashCheckedFile(app, snapshot, signal);
            deleted.push(candidate.path);
        } catch (error) {
            needsReview.push({ path: candidate.path, reason: messageFrom(error) });
        }
    }
    return { deleted, needsReview };
}
