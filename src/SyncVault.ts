import type { App } from "obsidian";
import type { StorageAccessor } from "./StorageAccessor/StorageAccessor.ts";
import { computeDigest } from "./util.ts";

export function checkSyncCancellation(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new DOMException("Sync stopped.", "AbortError");
    }
}

export function isVaultFilePath(path: string): boolean {
    return !/^[A-Za-z]:/.test(path) && !path.includes("\\") && !path.includes("\0") &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function decodeText(data: ArrayBuffer): string | null {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
        return null;
    }
}

async function replaceBinaryWhenUnchanged(
    adapter: App["vault"]["adapter"],
    path: string,
    expectedDigest: string,
    data: ArrayBuffer,
    mtime: number,
) {
    const id = crypto.randomUUID();
    const incoming = `${path}.diffzip-incoming-${id}.tmp`;
    const slash = path.lastIndexOf("/");
    const extension = path.lastIndexOf(".");
    const split = extension > slash + 1 ? extension : path.length;
    const saved = `${path.slice(0, split)} (sync recovery ${id})${path.slice(split)}`;
    try {
        await adapter.writeBinary(incoming, data, { mtime });
        // Move the live inode before inspecting it. An edit saved after the
        // preview is then in the saved file when the digest check runs.
        await adapter.rename(path, saved);
        const current = await adapter.readBinary(saved);
        if (await computeDigest(new Uint8Array(current)) !== expectedDigest) {
            throw new Error(`Local file changed after planning: ${path}`);
        }
        await adapter.rename(incoming, path);
    } catch (error) {
        if (await adapter.exists(saved)) {
            try {
                await adapter.rename(saved, path);
            } catch {
                throw new Error(`Could not replace ${path}. The previous file is available as ${saved}.`);
            }
        }
        throw error;
    } finally {
        await adapter.remove(incoming).catch(() => undefined);
    }
    await adapter.remove(saved);
}

export function createSyncVault(app: App, vault: StorageAccessor) {
    const normalise = (path: string) => {
        if (!isVaultFilePath(path)) {
            throw new Error(`Invalid vault path: ${path}`);
        }
        return vault.normalizePath(path);
    };
    async function readLocal(path: string) {
        const target = normalise(path);
        const stat = await vault.stat(target);
        if (!stat || stat.type === "folder") {
            return null;
        }
        const data = await vault.readBinary(target);
        if (data === false) {
            throw new Error(`Could not read ${path}.`);
        }
        return { data, mtime: stat.mtime };
    }
    async function createLocal(path: string, data: ArrayBuffer, mtime: number): Promise<boolean> {
        const target = normalise(path);
        if (await vault.isExists(target)) {
            return false;
        }
        await vault.ensureDirectory(target);
        try {
            await app.vault.createBinary(target, data, { mtime });
            return true;
        } catch (error) {
            if (await vault.isExists(target)) {
                return false;
            }
            throw error;
        }
    }
    return {
        readLocal,
        createLocal,
        async replaceLocal(path: string, expectedDigest: string | null, data: ArrayBuffer, mtime: number) {
            if (expectedDigest === null) {
                if (!(await createLocal(path, data, mtime))) {
                    throw new Error(`A file appeared at ${path} after planning.`);
                }
                return;
            }
            const before = await readLocal(path);
            if (!before || await computeDigest(new Uint8Array(before.data)) !== expectedDigest) {
                throw new Error(`Local file changed after planning: ${path}`);
            }
            const target = normalise(path);
            const expectedText = decodeText(before.data);
            const replacementText = decodeText(data);
            if (expectedText !== null && replacementText !== null) {
                await app.vault.adapter.process(target, (actualText) => {
                    if (actualText !== expectedText) {
                        throw new Error(`Local file changed after planning: ${path}`);
                    }
                    return replacementText;
                }, { mtime });
            } else {
                await replaceBinaryWhenUnchanged(app.vault.adapter, target, expectedDigest, data, mtime);
            }
        },
    };
}
