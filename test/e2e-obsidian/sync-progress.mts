import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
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
}

const paths = ["preview-one.md", "preview-two.md"];

async function assertScanProgress(page: Page, title: string) {
    const observations = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipProgress);
    const scan = observations.filter((item) => item.title === title);
    assert.deepEqual(scan.map(({ path }) => path).sort(), paths);
    assert.deepEqual(scan.map(({ note }) => note), scan.map(({ path }) => path));
    assert.deepEqual(scan.map(({ completed, total }) => [completed, total]), [[0, 2], [1, 2]]);
}

const testSession = await startDiffZipTestSession({ restorePlan: "none" });
try {
    const backup = join(testSession.vault.path, "preview-backup");
    await mkdir(backup);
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
            Object.assign(plugin.settings, { desktopFolderEnabled: true, BackupFolderDesktop: backup });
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
        const observed = await page.evaluate(() => (globalThis as unknown as SyncProgressTestWindow).diffZipProgress);
        const pushing = observed.filter(({ title }) => title === "Push");
        assert(pushing.length > 0 && pushing.every(({ indeterminate }) => indeterminate));
        assert.equal(await dialog.locator(".diffzip-progress-bar").isVisible(), false);
        console.log("Both sync commands showed 0/2 and 1/2 during the vault scan. The automatic sync showed activity during the push and hid the bar on completion.");
    });
} finally {
    await stopDiffZipTestSession(testSession);
}
