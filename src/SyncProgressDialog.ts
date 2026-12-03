import { Modal, type App } from "obsidian";
import { compareSyncReviewPaths, type SyncDeletionReview, type SyncReviewItem } from "./SyncRemoteDeletions.ts";

type SyncProgressDialogOptions = {
    title: string;
    content: DocumentFragment;
    onCancel: () => void;
};

export class SyncProgressDialog extends Modal {
    private readonly options: SyncProgressDialogOptions;
    private cancelButton?: HTMLButtonElement;
    private applyRemoteDeletionsButton?: HTMLButtonElement;
    private buttonRowEl?: HTMLDivElement;
    private footerMessageEl?: HTMLDivElement;
    private reviewRootEl?: HTMLDivElement;
    private reviewStatusEl?: HTMLDivElement;
    private review?: SyncDeletionReview;
    private deletedInBackup: readonly string[] = [];
    private needsReview: readonly SyncReviewItem[] = [];
    private localDeletedCount?: number;
    private reviewApplicationController?: AbortController;
    private finished = false;
    private cancelRequested = false;

    constructor(app: App, options: SyncProgressDialogOptions) {
        super(app);
        this.options = options;
    }

    onOpen() {
        const { contentEl } = this;
        this.titleEl.setText(this.options.title);
        contentEl.empty();

        const wrapper = contentEl.createDiv({ cls: "diffzip-sync-progress-dialog" });

        wrapper.appendChild(this.options.content);

        const footer = wrapper.createDiv({ cls: "diffzip-sync-progress-footer" });

        this.footerMessageEl = footer.createDiv({ cls: "diffzip-sync-progress-message" });

        const buttonRow = footer.createDiv({ cls: "diffzip-sync-progress-buttons" });
        this.buttonRowEl = buttonRow;

        this.cancelButton = buttonRow.createEl("button", { text: "Stop" });
        this.cancelButton.type = "button";
        this.cancelButton.addEventListener("click", () => {
            if (this.finished) {
                this.close();
                return;
            }
            this.requestCancel();
        });
    }

    requestCancel() {
        if (this.cancelRequested || this.finished) return;
        this.cancelRequested = true;
        if (this.cancelButton) {
            this.cancelButton.disabled = true;
            this.cancelButton.textContent = "Stopping...";
        }
        this.setFooterMessage("Stopping...");
        this.options.onCancel();
    }

    setFooterMessage(message: string) {
        if (this.footerMessageEl) {
            this.footerMessageEl.textContent = message;
        }
    }

    finish(message: string, review?: SyncDeletionReview) {
        if (this.finished) return;
        this.finished = true;
        if (this.cancelButton) {
            this.cancelButton.disabled = false;
            this.cancelButton.textContent = "Close";
        }
        this.setFooterMessage(message);
        if (review) {
            this.review = review;
            this.deletedInBackup = review.deletedInBackup;
            this.needsReview = review.needsReview;
            this.renderReview();
        }
    }

    private renderReview() {
        const buttonRow = this.buttonRowEl;
        const footer = buttonRow?.parentElement;
        if (!buttonRow || !footer) {
            return;
        }

        if (!this.reviewRootEl) {
            this.reviewRootEl = footer.createDiv({ cls: "diffzip-sync-review" });
            footer.insertBefore(this.reviewRootEl, buttonRow);
        }
        const reviewRoot = this.reviewRootEl;
        reviewRoot.empty();

        const counts = reviewRoot.createDiv({ cls: "diffzip-sync-review-counts" });
        const deletedCount = counts.createDiv({ cls: "diffzip-sync-review-count" });
        const deletedHeading = deletedCount.createEl("h2", { text: "Deleted in Backup" });
        deletedHeading.createSpan({
            cls: "diffzip-sync-review-count-value",
            text: ` (${this.deletedInBackup.length})`,
        });

        const needsReviewCount = counts.createDiv({ cls: "diffzip-sync-review-count" });
        const needsReviewHeading = needsReviewCount.createEl("h2", { text: "Needs Review" });
        needsReviewHeading.createSpan({
            cls: "diffzip-sync-review-count-value",
            text: ` (${this.needsReview.length})`,
        });

        if (this.localDeletedCount !== undefined) {
            const count = this.localDeletedCount;
            reviewRoot.createDiv({
                cls: "diffzip-sync-review-deleted-local",
                text: `Deleted ${count} local ${count === 1 ? "file" : "files"}.`,
            });
        }

        if (this.deletedInBackup.length > 0 || this.needsReview.length > 0) {
            const list = reviewRoot.createDiv({
                cls: "diffzip-sync-review-list",
                attr: { role: "region", "aria-label": "Sync result files", tabindex: 0 },
            });
            this.renderReviewSection(list, "Deleted in Backup", this.deletedInBackup);
            this.renderReviewSection(list, "Needs Review", this.needsReview);
        }

        this.reviewStatusEl = reviewRoot.createDiv({
            cls: "diffzip-sync-review-status",
            attr: { role: "status", "aria-live": "polite" },
        });
        this.updateApplyButton();
    }

    private renderReviewSection(list: HTMLDivElement, label: string, entries: readonly (string | SyncReviewItem)[]) {
        if (entries.length === 0) {
            return;
        }
        const section = list.createEl("section", {
            cls: "diffzip-sync-review-section",
            attr: { "aria-label": label },
        });
        section.createDiv({
            cls: "diffzip-sync-review-section-title",
            text: label,
            attr: { "aria-hidden": "true" },
        });
        const items = section.createEl("ul", { cls: "diffzip-sync-review-items" });

        for (const entry of entries.slice().sort((left, right) => {
            const leftPath = typeof left === "string" ? left : left.path;
            const rightPath = typeof right === "string" ? right : right.path;
            return compareSyncReviewPaths(leftPath, rightPath);
        })) {
            const path = typeof entry === "string" ? entry : entry.path;
            const item = items.createEl("li", { cls: "diffzip-sync-review-item" });
            item.createSpan({ cls: "diffzip-sync-review-path", text: path });
            const reason = typeof entry === "string" ? undefined : entry.reason;
            if (reason !== undefined) {
                item.createSpan({ cls: "diffzip-sync-review-reason", text: reason });
            }
        }
    }

    private updateApplyButton() {
        const shouldShow = this.deletedInBackup.length > 0;
        if (!shouldShow) {
            this.applyRemoteDeletionsButton?.remove();
            this.applyRemoteDeletionsButton = undefined;
            return;
        }

        if (!this.applyRemoteDeletionsButton && this.buttonRowEl) {
            const button = this.buttonRowEl.createEl("button", {
                text: "Apply Remote Deletions",
            });
            button.type = "button";
            button.addEventListener("click", () => {
                void this.applyRemoteDeletions();
            });
            if (this.cancelButton) {
                this.buttonRowEl.insertBefore(button, this.cancelButton);
            }
            this.applyRemoteDeletionsButton = button;
        }
    }

    private async applyRemoteDeletions() {
        const apply = this.review?.applyRemoteDeletions;
        const button = this.applyRemoteDeletionsButton;
        if (!apply || !button || this.reviewApplicationController) {
            return;
        }

        const controller = new AbortController();
        this.reviewApplicationController = controller;
        button.disabled = true;
        button.textContent = "Applying Remote Deletions...";
        this.reviewStatusEl?.setText("Applying remote deletions...");

        try {
            const result = await apply(controller.signal);
            if (controller.signal.aborted) {
                return;
            }
            if (result === undefined) {
                this.reviewStatusEl?.setText("Remote deletions were cancelled.");
                return;
            }

            this.deletedInBackup = [];
            this.needsReview = [...this.needsReview, ...result.needsReview];
            this.localDeletedCount = result.deleted.length;
            this.renderReview();
            this.cancelButton?.focus();
        } catch (error) {
            if (!controller.signal.aborted) {
                const detail = error instanceof Error ? error.message : String(error);
                this.reviewStatusEl?.setText(`Could not apply remote deletions. ${detail}`);
            }
        } finally {
            if (this.reviewApplicationController === controller) {
                this.reviewApplicationController = undefined;
                button.disabled = false;
                button.textContent = "Apply Remote Deletions";
            }
        }
    }

    onClose() {
        super.onClose();
        this.reviewApplicationController?.abort();
        this.reviewApplicationController = undefined;
        if (!this.finished && !this.cancelRequested) {
            this.requestCancel();
        }
        this.contentEl.empty();
    }
}
