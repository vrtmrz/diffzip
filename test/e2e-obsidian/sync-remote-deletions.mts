import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { withObsidianPage } from "@vrtmrz/obsidian-test-session";
import type { App, TFile } from "obsidian";
import type { Locator, Page } from "playwright";
import type { DiffZipBackupSettings, FileInfo, FileInfos } from "../../src/types.ts";
import {
    DIFFZIP_PLUGIN_ID,
    startDiffZipTestSession,
    stopDiffZipTestSession,
} from "./harness.mts";

const DELETE_PATHS = ["z/Alpha.md", "a/Bravo.md", "a/Shared.md", "z/Shared.md"];
const EDITED_PATH = "review/Edited.md";
const NO_BASELINE_PATH = "review/NoBaseline.md";
const MISSING_CATALOGUE_PATH = "review/MissingCatalogue.md";
const MISSING_LOCAL_PATH = "review/MissingLocal.md";
const UNAVAILABLE_PATH = "review/Unavailable.md";
const HELD_PATHS = [
    EDITED_PATH,
    NO_BASELINE_PATH,
    MISSING_CATALOGUE_PATH,
    MISSING_LOCAL_PATH,
    UNAVAILABLE_PATH,
    ...Array.from({ length: 100 }, (_, index) => `review/synthetic/held-${String(index + 1).padStart(3, "0")}.md`),
];
const INITIAL_PATHS = [...DELETE_PATHS, EDITED_PATH, MISSING_CATALOGUE_PATH, MISSING_LOCAL_PATH, UNAVAILABLE_PATH];
const TOMBSTONE_PROCESSED_AT = Date.parse("2030-01-01T00:00:00.000Z");

interface SyncDeletionTestWindow {
    app: {
        vault: App["vault"];
        plugins: {
            plugins: Record<string, {
                settings: DiffZipBackupSettings;
                openBackupSession(): Promise<{ catalogue: { toc: FileInfos } }>;
            }>;
        };
        commands: { executeCommandById(id: string): boolean };
    };
}

async function executeAutomaticSync(page: Page): Promise<void> {
    const executed = await page.evaluate((pluginId) => {
        const root = globalThis as unknown as SyncDeletionTestWindow;
        return root.app.commands.executeCommandById(`${pluginId}:sync-remote-keep-both`);
    }, DIFFZIP_PLUGIN_ID);
    assert.equal(executed, true, "The automatic preserving sync command should be available");
}

async function seedVaultAndBackupSetting(page: Page, backupPath: string): Promise<void> {
    await page.evaluate(async ({ pluginId, backupPath, paths }) => {
        const root = globalThis as unknown as SyncDeletionTestWindow;
        const plugin = root.app.plugins.plugins[pluginId];
        if (!plugin) throw new Error(`DiffZip is not loaded: ${pluginId}`);
        Object.assign(plugin.settings, {
            desktopFolderEnabled: true,
            bucketEnabled: false,
            BackupFolderDesktop: backupPath,
        });

        const folders = [...new Set(paths.map((path) => path.slice(0, path.lastIndexOf("/"))))];
        for (const folder of folders) {
            if (!root.app.vault.getAbstractFileByPath(folder)) {
                await root.app.vault.createFolder(folder);
            }
        }
        for (const path of paths) {
            await root.app.vault.create(path, `Shared baseline for ${path}`);
        }
    }, { pluginId: DIFFZIP_PLUGIN_ID, backupPath, paths: INITIAL_PATHS });
}

async function waitForInitialPush(page: Page): Promise<void> {
    const progress = page.locator(".diffzip-sync-progress-dialog");
    const message = progress.locator(".diffzip-sync-progress-message");
    await message.getByText("Sync completed. Pulled 0, pushed 8.", { exact: true }).waitFor({ timeout: 15_000 });
    await progress.getByRole("button", { name: "Close", exact: true }).click();
    await progress.waitFor({ state: "detached", timeout: 10_000 });
}

function tombstone(filename: string, previous?: FileInfo): FileInfo {
    const modified = new Date(TOMBSTONE_PROCESSED_AT).toISOString();
    return {
        filename,
        digest: "",
        mtime: TOMBSTONE_PROCESSED_AT,
        processed: TOMBSTONE_PROCESSED_AT,
        missing: true,
        history: [
            ...(previous?.history ?? []),
            {
                zipName: "remote-deletion-fixture.zip",
                modified,
                processed: TOMBSTONE_PROCESSED_AT,
                digest: "",
                missing: true,
            },
        ],
    };
}

async function prepareRemoteDeletionFixture(page: Page, backupPath: string): Promise<string> {
    const cataloguePath = join(backupPath, "backupinfo.md");
    const toc = await page.evaluate(async (pluginId) => {
        const root = globalThis as unknown as SyncDeletionTestWindow;
        const plugin = root.app.plugins.plugins[pluginId];
        if (!plugin) throw new Error(`DiffZip is not loaded: ${pluginId}`);
        return (await plugin.openBackupSession()).catalogue.toc;
    }, DIFFZIP_PLUGIN_ID);
    const nextToc: FileInfos = { ...toc };
    for (const path of INITIAL_PATHS) {
        assert(nextToc[path], `The successful initial push should publish ${path}`);
    }

    for (const path of DELETE_PATHS) {
        nextToc[path] = tombstone(path, nextToc[path]);
    }
    nextToc[EDITED_PATH] = tombstone(EDITED_PATH, nextToc[EDITED_PATH]);
    nextToc[NO_BASELINE_PATH] = tombstone(NO_BASELINE_PATH);
    delete nextToc[MISSING_CATALOGUE_PATH];
    nextToc[UNAVAILABLE_PATH] = {
        filename: UNAVAILABLE_PATH,
        digest: "",
        mtime: TOMBSTONE_PROCESSED_AT,
        history: [],
    };

    for (const path of HELD_PATHS.slice(5)) {
        nextToc[path] = {
            filename: path,
            digest: "",
            mtime: TOMBSTONE_PROCESSED_AT,
            history: [],
        };
    }

    await writeFile(cataloguePath, `\`\`\`\n${JSON.stringify(nextToc)}\n\`\`\`\n`, "utf8");
    return await readFile(cataloguePath, "utf8");
}

async function prepareLocalReviewCases(page: Page): Promise<void> {
    await page.evaluate(async ({ editedPath, missingPath, newPath }) => {
        const root = globalThis as unknown as SyncDeletionTestWindow;
        const editedFile = root.app.vault.getAbstractFileByPath(editedPath);
        if (!editedFile) throw new Error(`Missing local edit fixture: ${editedPath}`);
        await root.app.vault.modify(editedFile as TFile, "Local edit after the shared baseline");

        const missingFile = root.app.vault.getAbstractFileByPath(missingPath);
        if (!missingFile) throw new Error(`Missing active-remote fixture: ${missingPath}`);
        await root.app.vault.delete(missingFile, true);

        const folder = newPath.slice(0, newPath.lastIndexOf("/"));
        if (!root.app.vault.getAbstractFileByPath(folder)) {
            await root.app.vault.createFolder(folder);
        }
        await root.app.vault.create(newPath, "Local file without a shared baseline");
    }, {
        editedPath: EDITED_PATH,
        missingPath: MISSING_LOCAL_PATH,
        newPath: NO_BASELINE_PATH,
    });
}

async function waitForReview(page: Page): Promise<Locator> {
    const review = page.locator(".diffzip-sync-review");
    await review.waitFor({ state: "visible", timeout: 20_000 });
    await review.getByRole("heading", { name: /Deleted in Backup/ }).waitFor();
    await review.getByRole("heading", { name: /Needs Review/ }).waitFor();
    return review;
}

async function assertReviewGroupsAndLayout(page: Page, review: Locator): Promise<void> {
    await page.setViewportSize({ width: 390, height: 680 });
    await page.evaluate(() => document.body.classList.add("is-mobile", "is-phone"));

    const deletedHeading = review.getByRole("heading", { name: /Deleted in Backup/ });
    const heldHeading = review.getByRole("heading", { name: /Needs Review/ });
    assert.match((await deletedHeading.textContent()) ?? "", /\b4\b/);
    assert.match((await heldHeading.textContent()) ?? "", /\b105\b/);

    const reviewList = review.locator(".diffzip-sync-review-list");
    assert.equal(await reviewList.count(), 1, "The result groups should share one scrollable list");
    const listData = await reviewList.evaluate((list) => {
        const rowTexts = (selector: string) =>
            Array.from(list.querySelectorAll(selector), (row) => row.textContent ?? "");
        return {
            deletedRows: rowTexts('.diffzip-sync-review-section[aria-label="Deleted in Backup"] .diffzip-sync-review-item'),
            heldRows: rowTexts('.diffzip-sync-review-section[aria-label="Needs Review"] .diffzip-sync-review-path'),
            allRows: rowTexts(".diffzip-sync-review-item"),
            scrollHeight: list.scrollHeight,
            clientHeight: list.clientHeight,
            overflowY: getComputedStyle(list).overflowY,
        };
    });
    assert.equal(listData.deletedRows.length, DELETE_PATHS.length);
    assert.equal(listData.heldRows.length, HELD_PATHS.length);
    assert.deepEqual(listData.heldRows, [...HELD_PATHS].sort((left, right) =>
        basename(left).localeCompare(basename(right)) || left.localeCompare(right)
    ), "Review rows should also sort by filename");
    for (const path of DELETE_PATHS) {
        assert(listData.deletedRows.some((row) => row.includes(path)), `${path} should be grouped as deleted in backup`);
    }
    for (const path of HELD_PATHS) {
        assert(listData.heldRows.some((row) => row.includes(path)), `${path} should stay in needs review`);
    }

    const allRows = listData.allRows;
    assert.equal(allRows.length, DELETE_PATHS.length + HELD_PATHS.length, "Each path should have one list row");
    for (const path of [...DELETE_PATHS, ...HELD_PATHS]) {
        assert.equal(await review.getByText(path, { exact: true }).count(), 1, `${path} should appear once`);
    }

    const deletedOrder = DELETE_PATHS.map((path) => listData.deletedRows.findIndex((row) => row.includes(path)));
    assert(deletedOrder.every((index) => index >= 0));
    assert.deepEqual(
        [...deletedOrder].sort((left, right) => left - right),
        deletedOrder,
        "Deletion rows should sort by filename, then full vault path",
    );

    assert(listData.scrollHeight > listData.clientHeight, "The review list should overflow its viewport");
    assert(["auto", "scroll"].includes(listData.overflowY), "The review list should scroll independently");

    await reviewList.evaluate((list) => {
        list.scrollTop = list.scrollHeight;
    });
    const applyButton = page.locator(".diffzip-sync-progress-dialog")
        .getByRole("button", { name: "Apply Remote Deletions", exact: true });
    await applyButton.waitFor({ state: "visible" });
    const buttonBox = await applyButton.boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert(buttonBox, "The delete action should have a visible layout box");
    assert(buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= viewport.width);
    assert(buttonBox.y >= 0 && buttonBox.y + buttonBox.height <= viewport.height, "The delete action should stay visible while the held list scrolls");
}

async function openDeleteConfirmation(page: Page): Promise<Locator> {
    await page.locator(".diffzip-sync-progress-dialog")
        .getByRole("button", { name: "Apply Remote Deletions", exact: true }).click();
    const confirmation = page.locator(".modal-container").filter({ hasText: "Delete 4 local files" }).last();
    await confirmation.getByText("Apply Remote Deletions", { exact: true }).waitFor({ timeout: 10_000 });
    await confirmation.getByRole("button", { name: "Delete 4 local files", exact: true }).waitFor();
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).waitFor();
    return confirmation;
}

async function assertVaultFiles(page: Page, expectedPresent: string[], expectedMissing: string[] = []): Promise<void> {
    await page.waitForFunction(({ expectedPresent, expectedMissing }) => {
        const root = globalThis as unknown as SyncDeletionTestWindow;
        return expectedPresent.every((path) => root.app.vault.getAbstractFileByPath(path) !== null) &&
            expectedMissing.every((path) => root.app.vault.getAbstractFileByPath(path) === null);
    }, { expectedPresent, expectedMissing }, { timeout: 10_000 });
}

async function main(): Promise<void> {
    const testSession = await startDiffZipTestSession({ restorePlan: "none" });
    const backupPath = join(testSession.vault.path, "remote-deletion-backup");
    try {
        await mkdir(backupPath, { recursive: true });
        await withObsidianPage(testSession.session.remoteDebuggingPort, async (page) => {
            await seedVaultAndBackupSetting(page, backupPath);
            await executeAutomaticSync(page);
            await waitForInitialPush(page);

            const originalRemoteCatalogue = await prepareRemoteDeletionFixture(page, backupPath);
            await prepareLocalReviewCases(page);
            await page.setViewportSize({ width: 390, height: 680 });
            await page.evaluate(() => document.body.classList.add("is-mobile", "is-phone"));
            await executeAutomaticSync(page);

            const review = await waitForReview(page);
            await assertReviewGroupsAndLayout(page, review);

            const confirmation = await openDeleteConfirmation(page);
            await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
            await page.locator(".modal-container").filter({ hasText: "Delete 4 local files" })
                .waitFor({ state: "detached", timeout: 10_000 });
            await review.getByText("Remote deletions were cancelled.", { exact: true }).waitFor();
            await assertVaultFiles(
                page,
                [...DELETE_PATHS, EDITED_PATH, NO_BASELINE_PATH, MISSING_CATALOGUE_PATH, UNAVAILABLE_PATH],
                [MISSING_LOCAL_PATH],
            );

            const latestConfirmation = await openDeleteConfirmation(page);
            await page.evaluate(async (path) => {
                const root = globalThis as unknown as SyncDeletionTestWindow;
                const file = root.app.vault.getAbstractFileByPath(path);
                if (!file) throw new Error(`Missing file to edit during confirmation: ${path}`);
                await root.app.vault.modify(file as TFile, "Edited while deletion confirmation was open");
            }, DELETE_PATHS[0]);
            await latestConfirmation.getByRole("button", { name: "Delete 4 local files", exact: true }).click();
            await page.locator(".modal-container").filter({ hasText: "Delete 4 local files" })
                .waitFor({ state: "detached", timeout: 15_000 });

            await assertVaultFiles(
                page,
                [DELETE_PATHS[0], EDITED_PATH, NO_BASELINE_PATH, MISSING_CATALOGUE_PATH, UNAVAILABLE_PATH],
                [...DELETE_PATHS.slice(1), MISSING_LOCAL_PATH],
            );
            await review.getByText("Deleted 3 local files.", { exact: true }).waitFor();
            await review.getByRole("heading", { name: "Needs Review (106)", exact: true }).waitFor();
            assert.equal(
                await page.locator(".diffzip-sync-progress-dialog")
                    .getByRole("button", { name: "Apply Remote Deletions", exact: true }).count(),
                0,
            );
            assert.equal(await readFile(join(backupPath, "backupinfo.md"), "utf8"), originalRemoteCatalogue,
                "Applying remote deletions should change only the local Vault");
            const localEdit = await page.evaluate(async (path) => {
                const root = globalThis as unknown as SyncDeletionTestWindow;
                const file = root.app.vault.getAbstractFileByPath(path);
                if (!file) return null;
                return await root.app.vault.read(file as TFile);
            }, DELETE_PATHS[0]);
            assert.equal(localEdit, "Edited while deletion confirmation was open");
            console.log("Automatic remote deletion review classified, ordered, cancelled, and revalidated local files in real Obsidian");
        });
    } finally {
        await stopDiffZipTestSession(testSession);
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
});
