import type { UiInteractions } from "@vrtmrz/obsidian-plugin-kit/ui";
import type { App } from "obsidian";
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

async function trashUnchangedFile(
    app: App,
    readLocal: ReturnType<typeof createSyncVault>["readLocal"],
    { path, expectedLocalDigest }: PreservingSyncRemoteDeletion,
    signal: AbortSignal,
): Promise<boolean> {
    const file = app.vault.getFileByPath(path);
    const local = await readLocal(path);
    if (local === null) {
        return false;
    }
    if (!file) {
        throw new Error("Obsidian could not access this file for deletion.");
    }
    const digest = await computeDigest(new Uint8Array(local.data));
    const current = await app.vault.adapter.stat(path);
    if (digest !== expectedLocalDigest || app.vault.getFileByPath(path) !== file || file.path !== path ||
        current?.type !== "file" || current.mtime !== local.mtime || current.size !== local.data.byteLength) {
        throw new Error("The local file changed after sync.");
    }
    checkSyncCancellation(signal);
    await app.fileManager.trashFile(file);
    return true;
}

export async function applyRemoteSyncDeletions(
    candidates: readonly PreservingSyncRemoteDeletion[],
    { app, vault, includes, verifyBackup }: RemoteDeletionContext,
    signal: AbortSignal,
): Promise<SyncDeletionResult> {
    try {
        await verifyBackup();
    } catch (error) {
        const reason = messageFrom(error);
        return { deleted: [], needsReview: candidates.map(({ path }) => ({ path, reason })) };
    }

    const deleted: string[] = [];
    const needsReview: SyncReviewItem[] = [];
    const { readLocal } = createSyncVault(app, vault);
    for (const candidate of candidates) {
        if (signal.aborted) {
            break;
        }
        if (!includes(candidate.path)) {
            needsReview.push({ path: candidate.path, reason: "File is outside the current sync scope." });
            continue;
        }
        try {
            if (await trashUnchangedFile(app, readLocal, candidate, signal)) {
                deleted.push(candidate.path);
            }
        } catch (error) {
            needsReview.push({ path: candidate.path, reason: messageFrom(error) });
        }
    }
    return { deleted, needsReview };
}
