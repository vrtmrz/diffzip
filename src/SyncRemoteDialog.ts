import { Modal, Notice, TFile, type App } from "obsidian";
import { mount, unmount } from "svelte";
import { ProgressFragment } from "./ProgressFragment.ts";
import { confirmWithMessage } from "./dialog.ts";
import type DiffZipBackupPlugin from "../main.ts";
import type { BackupSession } from "../main.ts";
import { planKeepBoth, type SyncVersion } from "./PreservingSync.ts";
import SyncRemoteComponent from "./SyncRemote.svelte";
import {
    buildSyncItems,
    type SyncItem,
    type SyncOperation,
} from "./SyncPlanner.ts";
import { executeFetch } from "./SyncEngine.ts";

export type { SyncAction, SyncItem, SyncOperation } from "./SyncPlanner.ts";

const OP_ORDER: Record<SyncOperation, number> = {
    Conflict: 0,
    Add: 1,
    Updated: 2,
    Old: 3,
    Delete: 4,
    "Extra (Delete)": 5,
    Same: 6,
};

export class SyncRemoteDialog extends Modal {
    component?: ReturnType<typeof mount>;
    private preview?: { session: BackupSession; local: ReadonlyMap<string, SyncVersion> };

    constructor(
        app: App,
        public plugin: DiffZipBackupPlugin,
    ) {
        super(app);
    }

    async onOpen() {
        const { contentEl } = this;
        this.titleEl.setText("Selective Sync Remote");
        contentEl.empty();

        const status = contentEl.createDiv({
            text: "Downloading remote backup info...",
            attr: { role: "status" },
        });

        try {
            const session = await this.plugin.openBackupSession();
            const include = this.plugin.syncScope(session.target);
            const title = "Scanning local vault...";
            status.setText(title);
            const progress = new ProgressFragment({ title });
            const local = await this.plugin.scanSyncVault(include, (path, completed, total) => {
                if (completed === 0) {
                    progress.total = total;
                    status.replaceWith(progress.fragment);
                }
                progress.note = path;
                progress.value = completed;
            });
            progress.value = local.size;
            const remote = Object.fromEntries(Object.entries(session.catalogue.toc).filter(([path]) => include(path)));
            const items = buildSyncItems(remote, local, {
                destructiveDefaultsEnabled: session.target.storage.settings.defaultDestructiveSyncActions,
                mtimeToleranceMs: 2000,
            });
            this.preview = { session, local };
            items.sort((a, b) => {
                const oDiff = OP_ORDER[a.operation] - OP_ORDER[b.operation];
                return oDiff !== 0 ? oDiff : a.filename.localeCompare(b.filename);
            });

            // Phase 2: Show Svelte table
            contentEl.empty();
            this.component = mount(SyncRemoteComponent, {
                target: contentEl,
                props: {
                    initialItems: items,
                    onApply: async (updatedItems: SyncItem[]) => {
                        await this.applySync(updatedItems);
                    },
                    onCancel: () => this.close(),
                },
            });
        } catch (e) {
            this.close();
            new Notice(
                `Check and mirror remote failed: ${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    async applySync(items: SyncItem[]) {
        const fetchItems = items.filter((i) => i.action === "Fetch");
        const sendItems = items.filter((i) => i.action === "Send");
        const conflicts = items.filter((i) => i.action === "Keep Both");
        const preview = this.preview;

        if (fetchItems.length === 0 && sendItems.length === 0 && conflicts.length === 0) {
            this.close();
            new Notice("No sync action selected.");
            return;
        }

        const destructiveOps = items.filter(
            (i) =>
                i.action !== "None" &&
                ["Delete", "Extra (Delete)"].includes(i.operation),
        );

        if (destructiveOps.length > 0) {
            const APPLY = "Apply";
            const CANCEL = "Cancel";
            const msg = `**${destructiveOps.length}** destructive sync operation(s) are selected (Delete / Extra (Delete)).\n\nAre you sure you want to proceed?`;
            const result = await confirmWithMessage(
                this.plugin,
                "Confirm Apply",
                msg,
                [APPLY, CANCEL],
                CANCEL,
            );
            if (result !== APPLY) return;
        }

        this.close();

        try {
            await this.plugin.runExclusiveSync(async () => {
                const session = preview?.session ?? await this.plugin.openBackupSession();
                await session.catalogue.verify();
                const fetched = fetchItems.length > 0 ? await this.applyFetch(fetchItems, session) : { done: 0, failed: [] };
                if (fetched.failed.length > 0) {
                    const names = fetched.failed.map((path) => `- ${path}`).join("\n");
                    await confirmWithMessage(this.plugin, "Sync stopped by fetch errors",
                        `${fetched.done} file(s) fetched.\n\nFailed to fetch:\n${names}`, ["Close"], "Close");
                    return;
                }
                const copies: string[] = [];
                if (conflicts.length > 0 && preview) {
                    const plan = planKeepBoth(preview.local, session.catalogue.toc, conflicts.map((item) => item.filename));
                    const result = await this.plugin.runPreservingPlan(plan, session);
                    copies.push(...result.copies);
                    if (result.held.length > 0) {
                        new Notice(`Held for review: ${result.held.map(({ path }) => path).join(", ")}`);
                    }
                }
                const sent = await this.applySend(sendItems, session);
                const copyInfo = copies.length > 0 ? `\nConflict copies: ${copies.join(", ")}` : "";
                new Notice(`Sync completed. Fetch: ${fetched.done}, Send: ${sent}.${copyInfo}`);
            });
        } catch (error) {
            new Notice(`Sync failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    async applyFetch(fetchItems: SyncItem[], session?: BackupSession) {
        return await this.plugin.runWhileAwake("selective-sync-fetch", () => this.applyFetchWithoutWakeLock(fetchItems, session));
    }

    private async applyFetchWithoutWakeLock(fetchItems: SyncItem[], session?: BackupSession) {
        const totalOps = fetchItems.length;
        const progress = new ProgressFragment({
            title: "Mirroring remote...",
            value: 0,
            total: totalOps,
        });
        const progressNotice = new Notice(progress.fragment, 0);
        progressNotice.messageEl.classList.add("diffzip-progress-notice-message");
        let done = 0;

        const result = await executeFetch(
            fetchItems,
            { extract: (zipName, files) => this.plugin.extractSyncFiles(zipName, files, session?.target) },
            {
                deleteLocal: async (filename) => {
                    const abstractFile = this.app.vault.getAbstractFileByPath(filename);
                    if (abstractFile instanceof TFile) {
                        await this.app.fileManager.trashFile(abstractFile);
                    }
                    return true;
                },
            },
            (note) => {
                progress.note = note;
                progress.value = ++done;
            },
        );

        progressNotice.hide();
        if (result.failed.length > 0) {
            this.plugin.logWrite(
                `**${result.done - result.failed.length}** file(s) mirrored.\n**${result.failed.length}** failed:\n${result.failed.map((f) => `- ${f}`).join("\n")}`,
            );
        }
        return result;
    }

    async applySend(sendItems: SyncItem[], session: BackupSession): Promise<number> {
        return await this.plugin.runWhileAwake("selective-sync-send", async () => {
            const { sentCount, oversizedFiles } = await this.plugin.sendSyncFiles(sendItems, session);
            if (oversizedFiles.length > 0) {
                new Notice(`Oversized files were placed in separate ZIPs: ${oversizedFiles.join(", ")}`);
            }
            return sentCount;
        });
    }

    onClose() {
        if (this.component) {
            void unmount(this.component);
            this.component = undefined;
        }
        const { contentEl } = this;
        contentEl.empty();
    }
}
