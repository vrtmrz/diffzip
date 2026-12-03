import { Modal, type App } from "obsidian";
import { mount, unmount } from "svelte";
import RestoreRevisionDialogComponent from "./RestoreRevisionDialog.svelte";
import type DiffZipBackupPlugin from "../main.ts";
import { listFullBackups } from "./FullBackup.ts";
import { LATEST } from "./restoreConstants.ts";

export const VIEW_TYPE_RESTORE = "diffzip-view-restore";
export { LATEST };

export class RestoreDialog extends Modal {
    constructor(
        app: App,
        public plugin: DiffZipBackupPlugin
    ) {
        super(app);
        this.containerEl.addClass("diffzip-restore-modal-container");
    }

    component?: ReturnType<typeof mount>;

    async onOpen() {
        const toc = await this.plugin.loadTOC();

        const containerEl = this.contentEl;
        containerEl.empty();
        this.setTitle("Restore (Revision Selector)");

        this.component = mount(RestoreRevisionDialogComponent, {
            target: containerEl,
            props: {
                plugin: this.plugin,
                toc,
                fullBackups: listFullBackups(toc),
                onCancel: () => this.close(),
                onApply: async (
                    selectedRevisions: Record<string, number>,
                    mode: "new" | "all" | "all-delete",
                    prefix: string
                ) => {
                    this.close();
                    const onlyNew = mode === "new";
                    const deleteMissing = mode === "all-delete";
                    await this.plugin.restoreVault(onlyNew, deleteMissing, selectedRevisions, prefix);
                },
                onApplyFullBackup: async (id: string, prefix: string) => {
                    this.close();
                    await this.plugin.restoreFullBackup(id, prefix);
                },
            },
        });
        return await Promise.resolve();
    }

    onClose() {
        if (this.component) {
            void unmount(this.component);
            this.component = undefined;
        }
        return super.onClose();
    }
}
