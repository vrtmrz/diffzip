import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { S3 } from "@aws-sdk/client-s3";
import { withObsidianPage } from "@vrtmrz/obsidian-test-session";
import type { App } from "obsidian";
import type { BackupCatalogue } from "../../src/BackupCatalogue.ts";
import {
    DIFFZIP_PLUGIN_ID,
    startDiffZipTestSession,
    stopDiffZipTestSession,
} from "./harness.mts";

type TestApp = Pick<App, "vault"> & {
    plugins: { plugins: Record<string, {
        settings: Record<string, unknown>;
        ui: Record<string, unknown>;
        openBackupSession(): Promise<{ catalogue: BackupCatalogue }>;
        createZip(verbosity: boolean): Promise<void>;
        createFullBackup(): Promise<void>;
        restoreFullBackup(id: string, prefix: string): Promise<void>;
    }> };
};

function docker(...args: string[]): string {
    const result = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
    if (result.status !== 0) {
        throw new Error(`Docker ${args[0]} failed. ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout.trim();
}

async function waitForRustFs(container: string): Promise<string> {
    const binding = docker("port", container, "9000/tcp");
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) {
        throw new Error(`Expected RustFS to listen on loopback, observed ${binding}`);
    }
    const endpoint = `http://${binding}`;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
        if (response?.ok) {
            return endpoint;
        }
        await delay(250);
    }
    throw new Error("RustFS did not become healthy within 30 seconds.");
}

async function main(): Promise<void> {
    const accessKey = `diffzip${randomBytes(6).toString("hex")}`;
    const secretKey = randomBytes(20).toString("hex");
    const region = "us-east-1";
    const bucket = "diffzip-rustfs-e2e";
    const container = docker(
        "run", "--detach", "--rm", "--name", `diffzip-rustfs-e2e-${accessKey}`,
        "--publish", "127.0.0.1::9000/tcp",
        "--tmpfs", "/data:rw,uid=10001,gid=10001,mode=0750,size=128m",
        "--tmpfs", "/logs:rw,uid=10001,gid=10001,mode=0750,size=32m",
        "--env", `RUSTFS_ACCESS_KEY=${accessKey}`, "--env", `RUSTFS_SECRET_KEY=${secretKey}`,
        "--env", "RUSTFS_ADDRESS=:9000", "--env", "RUSTFS_CONSOLE_ENABLE=false",
        "--env", "RUSTFS_OBS_LOG_DIRECTORY=/logs", "--env", "RUSTFS_OBS_LOGGER_LEVEL=error",
        process.env.DIFFZIP_RUSTFS_IMAGE ?? "rustfs/rustfs:1.0.0", "/data",
    );

    let s3: S3 | undefined;
    try {
        const endpoint = await waitForRustFs(container);
        const client = s3 = new S3({
            endpoint, region, forcePathStyle: true,
            credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
        });
        await client.createBucket({ Bucket: bucket });
        await client.putBucketCors({
            Bucket: bucket,
            CORSConfiguration: { CORSRules: [{
                AllowedOrigins: ["*"], AllowedMethods: ["GET", "HEAD", "PUT"], AllowedHeaders: ["*"],
                ExposeHeaders: ["ETag", "x-amz-request-id", "x-amz-id-2", "x-amz-checksum-crc32"],
            }] },
        });

        const session = await startDiffZipTestSession({ restorePlan: "none" });
        try {
            await withObsidianPage(session.session.remoteDebuggingPort, async (page) => {
                const { fullBackupId, previousZips } = await page.evaluate(async ({ pluginId, connection }) => {
                    const { app } = globalThis as typeof globalThis & { app: TestApp };
                    const plugin = app.plugins.plugins[pluginId];
                    const vault = app.vault;
                    Object.assign(plugin.settings, connection, {
                        desktopFolderEnabled: false, bucketEnabled: true, backupFolderBucket: "backup",
                        useCustomHttpHandler: true, maxFilesInZip: 1, passphraseOfZip: "RustFS test passphrase",
                    });

                    function check(condition: unknown, message: string): asserts condition {
                        if (!condition) {
                            throw new Error(message);
                        }
                    }
                    async function expectS3Error(operation: Promise<unknown>, status: number, code: string) {
                        try {
                            await operation;
                        } catch (error) {
                            const failure = error as { name?: string; Code?: string; $metadata?: { httpStatusCode: number } };
                            check(failure?.$metadata?.httpStatusCode === status &&
                                (failure.name === code || failure.Code === code), `Expected S3 ${status} ${code}, received ${error}`);
                            return;
                        }
                        throw new Error(`Expected S3 ${status} ${code}, but the operation succeeded`);
                    }

                    const catalogue = async () => (await plugin.openBackupSession()).catalogue;
                    plugin.settings.bucket = "diffzip-missing-bucket";
                    await expectS3Error(catalogue(), 404, "NoSuchBucket");
                    plugin.settings.bucket = connection.bucket;

                    const staleCreate = await catalogue();
                    check(Object.keys(staleCreate.toc).length === 0, "An existing bucket with no catalogue should open empty");
                    await vault.create("changed.md", "version one");
                    await vault.create("unchanged.md", "unchanged contents");
                    await plugin.createZip(false);
                    await expectS3Error(staleCreate.publish({}), 412, "PreconditionFailed");

                    plugin.settings.useCustomHttpHandler = false;
                    const staleUpdate = await catalogue();
                    const previousChanged = staleUpdate.toc["changed.md"]?.history.at(-1)?.zipName;
                    const previousUnchanged = staleUpdate.toc["unchanged.md"]?.history.at(-1)?.zipName;
                    check(previousChanged && previousUnchanged && previousChanged !== previousUnchanged,
                        "The standard handler should reopen both ZIPs published by the initial custom-handler backup");

                    await vault.adapter.write("changed.md", "version two");
                    const originalBackupUi = plugin.ui;
                    try {
                        plugin.ui = { ...originalBackupUi, confirmAction: async () => "cancel" };
                        await plugin.createFullBackup();
                        const afterCancel = await catalogue();
                        check(JSON.stringify(afterCancel.toc) === JSON.stringify(staleUpdate.toc),
                            "Cancelling a full backup should preserve the published catalogue");
                        plugin.ui = { ...originalBackupUi, confirmAction: async () => "create" };
                        await plugin.createFullBackup();
                    } finally {
                        plugin.ui = originalBackupUi;
                    }
                    await expectS3Error(staleUpdate.publish({}), 412, "PreconditionFailed");
                    const { toc } = await catalogue();
                    const changed = toc["changed.md"]?.history.find(({ fullBackupId }) => fullBackupId);
                    const unchanged = toc["unchanged.md"]?.history.find(({ fullBackupId }) => fullBackupId === changed?.fullBackupId);
                    check(changed?.fullBackupId && unchanged && changed.zipName !== unchanged.zipName,
                        "The full generation should contain both files in separate ZIPs after rejecting the stale update");
                    check(toc["changed.md"].history.some(({ zipName }) => zipName === previousChanged) &&
                        toc["unchanged.md"].history.some(({ zipName }) => zipName === previousUnchanged),
                        "The full generation should retain the earlier history for both files");
                    return { fullBackupId: changed.fullBackupId, previousZips: [previousChanged, previousUnchanged] };
                }, { pluginId: DIFFZIP_PLUGIN_ID, connection: { endPoint: endpoint, accessKey, secretKey, bucket, region } });

                const storedCatalogue = await client.getObject({ Bucket: bucket, Key: "backup/backupinfo.md" });
                const catalogueBytes = await storedCatalogue.Body?.transformToByteArray();
                assert.equal(new TextDecoder().decode(catalogueBytes?.subarray(0, 8)), "Salted__");
                for (const zipName of previousZips) {
                    await client.deleteObject({ Bucket: bucket, Key: `backup/${zipName}` });
                }
                const restored = await page.evaluate(async ({ pluginId, fullBackupId }) => {
                    const { app } = globalThis as typeof globalThis & { app: TestApp };
                    const plugin = app.plugins.plugins[pluginId];
                    const originalUi = plugin.ui;
                    plugin.ui = { ...originalUi, confirmAction: async () => "restore" };
                    try {
                        await plugin.restoreFullBackup(fullBackupId, "restored");
                    } finally {
                        plugin.ui = originalUi;
                    }
                    return [await app.vault.adapter.read("restored/changed.md"), await app.vault.adapter.read("restored/unchanged.md")];
                }, { pluginId: DIFFZIP_PLUGIN_ID, fullBackupId });
                assert.deepEqual(restored, ["version two", "unchanged contents"]);
            });
        } finally {
            await stopDiffZipTestSession(session);
        }
        console.log("RustFS E2E passed. The initial backup, both HTTP 412 guards, and full restore were verified.");
    } finally {
        s3?.destroy();
        try {
            docker("rm", "--force", container);
        } catch (error) {
            if (!(error instanceof Error && error.message.includes("No such container"))) {
                throw error;
            }
        }
    }
}

await main();
