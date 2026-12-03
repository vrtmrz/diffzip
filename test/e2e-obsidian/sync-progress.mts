import assert from "node:assert/strict";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { withObsidianPage } from "@vrtmrz/obsidian-test-session";
import type { App, Command } from "obsidian";
import type { Page } from "playwright";
import type { StorageAccessor } from "../../src/StorageAccessor/StorageAccessor.ts";
import type { DiffZipBackupSettings } from "../../src/types.ts";
import {
    DIFFZIP_PLUGIN_ID,
    startDiffZipTestSession,
    stopDiffZipTestSession,
} from "./harness.mts";

interface ScanProgress {
    title: string | null;
    path: string;
    note: string | null;
    completed: number;
    total: number;
    indeterminate: boolean;
}

type CountedProgress = Omit<ScanProgress, "path"> & {
    label: string | null;
};

interface SyncProgressTestWindow {
    app: {
        vault: App["vault"];
        plugins: { plugins: Record<string, {
            settings: DiffZipBackupSettings;
            vaultAccess: Pick<StorageAccessor, "readBinary">;
        }> };
        commands: {
            executeCommandById(id: string): boolean;
            listCommands(): Pick<Command, "id" | "name">[];
        };
    };
    diffZipProgress: ScanProgress[];
    diffZipCountedProgress: CountedProgress[];
}

const paths = ["preview-one.md", "preview-two.md"];

async function assertScanProgress(page: Page, title: string) {
    const observations = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipProgress);
    const scan = observations.filter((item) => item.title === title);
    assert.deepEqual(scan.map(({ path }) => path).sort(), paths);
    assert.deepEqual(scan.map(({ note }) => note), scan.map(({ path }) => path));
    assert.deepEqual(scan.map(({ completed, total }) => [completed, total]), [[0, 2], [1, 2]]);
}

async function observeSyncProgress(page: Page) {
    return await page.evaluateHandle(() => {
        const root = globalThis as unknown as SyncProgressTestWindow;
        root.diffZipCountedProgress = [];
        const observer = new MutationObserver(() => {
            const modal = document.querySelector(".diffzip-sync-progress-dialog");
            const bar = modal?.querySelector<HTMLProgressElement>(".diffzip-progress-bar");
            if (bar) {
                root.diffZipCountedProgress.push({
                    title: modal?.querySelector(".diffzip-progress-title")?.textContent ?? null,
                    label: modal?.querySelector(".diffzip-progress-numeric")?.textContent ?? null,
                    note: modal?.querySelector(".diffzip-progress-note")?.textContent ?? null,
                    completed: bar.value,
                    total: bar.max,
                    indeterminate: bar.position === -1,
                });
            }
        });
        observer.observe(document.body, {
            childList: true,
            attributes: true,
            attributeFilter: ["value", "max"],
            subtree: true,
        });
        return observer;
    });
}

function assertCountedStage(progress: CountedProgress[], title: string, total: number, maySwitchOnCompletion = false) {
    const stage = progress.filter((item) => item.title === title);
    const counts = [...new Set(stage.map(({ completed }) => completed))];
    const visibleTotal = maySwitchOnCompletion && !counts.includes(total) ? total - 1 : total;
    assert.deepEqual(counts, Array.from({ length: visibleTotal + 1 }, (_, index) => index), title);
    for (const observation of stage) {
        assert.equal(observation.total, total, title);
        assert.equal(observation.label, `${observation.completed} / ${total}`, title);
        assert.equal(observation.indeterminate, false, title);
    }
    return stage;
}

const testSession = await startDiffZipTestSession({ restorePlan: "none" });
try {
    const destinations = join(testSession.vault.path, ".sync-progress-backups");
    const backup = join(destinations, "preview");
    await mkdir(backup, { recursive: true });
    await withObsidianPage(testSession.session.remoteDebuggingPort, async (page) => {
        const commandNames = await page.evaluate((pluginId) => {
            const root = globalThis as unknown as SyncProgressTestWindow;
            const names = new Map(root.app.commands.listCommands().map(({ id, name }) => [id, name]));
            return [
                names.get(`${pluginId}:check-and-mirror-remote`),
                names.get(`${pluginId}:sync-remote-keep-both`),
            ];
        }, DIFFZIP_PLUGIN_ID);
        assert.deepEqual(commandNames, [
            "Differential ZIP Backup: Sync Remote Backup (Review Changes)",
            "Differential ZIP Backup: Sync Remote Backup (Keep Both)",
        ]);

        await page.evaluate(async ({ pluginId, paths, backup }) => {
            const root = globalThis as unknown as SyncProgressTestWindow;
            const plugin = root.app.plugins.plugins[pluginId];
            Object.assign(plugin.settings, { desktopFolderEnabled: true, BackupFolderDesktop: backup, maxFilesInZip: 1 });
            const storage = plugin.vaultAccess;
            const readBinary = storage.readBinary.bind(storage);
            root.diffZipProgress = [];
            for (const path of paths) {
                await root.app.vault.create(path, path);
            }

            storage.readBinary = async (path) => {
                if (paths.includes(path)) {
                    const modal = document.querySelector(".modal");
                    const bar = modal?.querySelector<HTMLProgressElement>(".diffzip-progress-bar");
                    if (bar) {
                        root.diffZipProgress.push({
                            title: modal?.querySelector(".diffzip-progress-title")?.textContent ?? null,
                            path,
                            note: modal?.querySelector(".diffzip-progress-note")?.textContent ?? null,
                            completed: bar.value,
                            total: bar.max,
                            indeterminate: bar.position === -1,
                        });
                    }
                }
                return await readBinary(path);
            };
            if (!root.app.commands.executeCommandById(`${pluginId}:check-and-mirror-remote`)) {
                throw new Error("Sync Remote Backup (Review Changes) is unavailable");
            }
        }, { pluginId: DIFFZIP_PLUGIN_ID, paths, backup });

        const table = page.locator(".diffzip-sync-table");
        for (const path of paths) {
            await table.getByText(path, { exact: true }).waitFor({ timeout: 8_000 });
        }
        await assertScanProgress(page, "Scanning local vault...");
        assert.equal(await page.locator(".modal .diffzip-progress-bar").count(), 0);
        await page.locator(".diffzip-sync-footer").getByRole("button", { name: "Cancel", exact: true }).click();

        const observer = await observeSyncProgress(page);
        await page.evaluate((pluginId) => {
            const root = globalThis as unknown as SyncProgressTestWindow;
            root.diffZipProgress = [];
            if (!root.app.commands.executeCommandById(`${pluginId}:sync-remote-keep-both`)) {
                throw new Error("Sync Remote Backup (Keep Both) is unavailable");
            }
        }, DIFFZIP_PLUGIN_ID);
        const dialog = page.locator(".diffzip-sync-progress-dialog");
        await dialog.getByText("Sync completed. Pulled 0, pushed 2.", { exact: true }).waitFor({ timeout: 12_000 });
        await assertScanProgress(page, "Checking files");
        const pushRun = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipCountedProgress);
        assertCountedStage(pushRun, "Push", 2);
        assertCountedStage(pushRun, "Verifying files", 2);
        assertCountedStage(pushRun, "Verifying files to push", 2, true);
        assertCountedStage(pushRun, "Verifying published files", 2);
        assert.equal(await dialog.locator(".diffzip-progress-bar").isVisible(), false);
        await dialog.getByRole("button", { name: "Close", exact: true }).click();

        const pullBackup = join(destinations, "pull");
        await rename(backup, pullBackup);
        await page.evaluate(async ({ pluginId, paths, pullBackup }) => {
            const root = globalThis as unknown as SyncProgressTestWindow;
            for (const path of paths) {
                const file = root.app.vault.getFileByPath(path);
                if (!file) throw new Error(`Missing test file: ${path}`);
                await root.app.vault.delete(file);
            }
            root.app.plugins.plugins[pluginId].settings.BackupFolderDesktop = pullBackup;
            root.diffZipCountedProgress = [];
            if (!root.app.commands.executeCommandById(`${pluginId}:sync-remote-keep-both`)) {
                throw new Error("Sync Remote Backup (Keep Both) is unavailable");
            }
        }, { pluginId: DIFFZIP_PLUGIN_ID, paths, pullBackup });

        try {
            const outcome = dialog.locator(".diffzip-sync-progress-message").filter({
                hasText: /^Sync (completed|failed|stopped)/,
            });
            await outcome.waitFor({ timeout: 12_000 });
            assert.equal(await outcome.textContent(), "Sync completed. Pulled 2, pushed 0.");
            const pullRun = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipCountedProgress);
            const pulls = assertCountedStage(pullRun, "Pull", 2);
            assert.deepEqual([...new Set(pulls.map(({ note }) => note))], paths);
            assertCountedStage(pullRun, "Verifying files", 2);
            assert.equal(await dialog.locator(".diffzip-progress-bar").isVisible(), false);
            await dialog.getByRole("button", { name: "Close", exact: true }).click();

            const conflictBackup = join(destinations, "conflicts");
            await rename(pullBackup, conflictBackup);
            await page.evaluate(async ({ pluginId, paths, conflictBackup }) => {
                const root = globalThis as unknown as SyncProgressTestWindow;
                for (const path of paths) {
                    const file = root.app.vault.getFileByPath(path);
                    if (!file) throw new Error(`Missing test file: ${path}`);
                    await root.app.vault.modify(file, `Local edit for ${path}`);
                }
                root.app.plugins.plugins[pluginId].settings.BackupFolderDesktop = conflictBackup;
                root.diffZipCountedProgress = [];
                if (!root.app.commands.executeCommandById(`${pluginId}:sync-remote-keep-both`)) {
                    throw new Error("Sync Remote Backup (Keep Both) is unavailable");
                }
            }, { pluginId: DIFFZIP_PLUGIN_ID, paths, conflictBackup });

            await outcome.waitFor({ timeout: 12_000 });
            assert.match(await outcome.textContent() ?? "", /^Sync completed\. Pulled 0, pushed 2\./);
            const conflictRun = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipCountedProgress);
            assertCountedStage(conflictRun, "Preparing conflict copies", 2, true);
            assertCountedStage(conflictRun, "Applying remote files", 2, true);
            assertCountedStage(conflictRun, "Push", 2);
            assert.equal(conflictRun.some(({ title }) => title === "Pull"), false);
        } finally {
            await observer.evaluate((instance) => instance.disconnect());
            await observer.dispose();
        }
        console.log("Both sync commands kept their IDs, and automatic sync showed completed file counts for Verify, Pull, and Push.");
    });
} finally {
    await stopDiffZipTestSession(testSession);
}
