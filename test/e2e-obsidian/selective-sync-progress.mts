import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withObsidianPage } from "@vrtmrz/obsidian-test-session";
import type { App } from "obsidian";
import type { StorageAccessor } from "../../src/StorageAccessor/StorageAccessor.ts";
import type { DiffZipBackupSettings } from "../../src/types.ts";
import {
    DIFFZIP_PLUGIN_ID,
    startDiffZipTestSession,
    stopDiffZipTestSession,
} from "./harness.mts";

interface ScanProgress {
    path: string;
    note: string | null;
    completed: number;
    total: number;
}

interface PreviewTestWindow {
    app: {
        vault: App["vault"];
        plugins: { plugins: Record<string, {
            settings: DiffZipBackupSettings;
            vaultAccess: Pick<StorageAccessor, "readBinary">;
        }> };
        commands: { executeCommandById(id: string): boolean };
    };
    diffZipPreviewProgress: ScanProgress[];
}

const testSession = await startDiffZipTestSession({ restorePlan: "none" });
const paths = ["preview-one.md", "preview-two.md"];
try {
    const backup = join(testSession.vault.path, "preview-backup");
    await mkdir(backup);
    await withObsidianPage(testSession.session.remoteDebuggingPort, async (page) => {
        await page.evaluate(async ({ pluginId, paths, backup }) => {
            const root = globalThis as unknown as PreviewTestWindow;
            const plugin = root.app.plugins.plugins[pluginId];
            Object.assign(plugin.settings, { desktopFolderEnabled: true, BackupFolderDesktop: backup });
            const storage = plugin.vaultAccess;
            const readBinary = storage.readBinary.bind(storage);
            root.diffZipPreviewProgress = [];
            for (const path of paths) {
                await root.app.vault.create(path, path);
            }

            storage.readBinary = async (path) => {
                if (paths.includes(path)) {
                    const modal = document.querySelector(".modal");
                    const bar = modal?.querySelector<HTMLProgressElement>(".diffzip-progress-bar");
                    if (bar) {
                        root.diffZipPreviewProgress.push({
                            path,
                            note: modal?.querySelector(".diffzip-progress-note")?.textContent ?? null,
                            completed: bar.value,
                            total: bar.max,
                        });
                    }
                }
                return await readBinary(path);
            };
            if (!root.app.commands.executeCommandById(`${pluginId}:check-and-mirror-remote`)) {
                throw new Error("Sync Remote Backup command is unavailable");
            }
        }, { pluginId: DIFFZIP_PLUGIN_ID, paths, backup });

        const table = page.locator(".diffzip-sync-table");
        for (const path of paths) {
            await table.getByText(path, { exact: true }).waitFor({ timeout: 8_000 });
        }
        const observed = await page.evaluate(() => (globalThis as unknown as PreviewTestWindow).diffZipPreviewProgress);
        assert.deepEqual(observed.map(({ path }) => path).sort(), paths);
        assert.deepEqual(observed.map(({ note }) => note), observed.map(({ path }) => path));
        assert.deepEqual(observed.map(({ completed, total }) => [completed, total]), [[0, 2], [1, 2]]);
        assert.equal(await page.locator(".modal .diffzip-progress-bar").count(), 0);
        console.log("Selective sync showed 0/2 and 1/2 before opening the comparison table.");
    });
} finally {
    await stopDiffZipTestSession(testSession);
}
