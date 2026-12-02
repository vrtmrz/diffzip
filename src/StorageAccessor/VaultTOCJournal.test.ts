import type { DataAdapter } from "obsidian";
import { readRecoverableVaultTOC, replaceVaultTOCWithJournal, settleVaultTOCJournal } from "./VaultTOCJournal.ts";

type Port = Parameters<typeof replaceVaultTOCWithJournal>[0];
const path = "backup/backupinfo.md";
const pending = `${path}.diffzip-pending`;
const current = new Uint8Array([93, 255, 53, 1]).buffer;
const next = new Uint8Array([52, 2, 255]).buffer;

class VaultPort implements Port {
    files = new Map([[path, current]]);
    failLiveWrite = false;
    failCleanup = false;

    stat(path: string) {
        return Promise.resolve(this.files.has(path) ? { type: "file" as const, ctime: 0, mtime: 0, size: 1 } : null);
    }
    readBinary(path: string) {
        const data = this.files.get(path);
        return data ? Promise.resolve(data) : Promise.reject(new Error("missing"));
    }
    writeBinary(path: string, data: ArrayBuffer, _options?: Parameters<DataAdapter["writeBinary"]>[2]) {
        if (this.failLiveWrite && path === "backup/backupinfo.md") {
            this.files.set(path, data.slice(0, 1));
            return Promise.reject(new Error("interrupted overwrite"));
        }
        this.files.set(path, data);
        return Promise.resolve();
    }
    async rename(from: string, to: string) {
        if (this.files.has(to)) {
            throw new Error("destination occupied");
        }
        this.files.set(to, await this.readBinary(from));
        this.files.delete(from);
    }
    remove(path: string) {
        if (this.failCleanup && path === pending) {
            return Promise.reject(new Error("interrupted cleanup"));
        }
        this.files.delete(path);
        return Promise.resolve();
    }
}

function assertBytes(actual: ArrayBuffer | null, expected: ArrayBuffer) {
    if (!actual || String(new Uint8Array(actual)) !== String(new Uint8Array(expected))) {
        throw new Error("Unexpected raw catalogue bytes");
    }
}

Deno.test("binary catalogue users can recover the previous bytes after an interrupted overwrite", async () => {
    const adapter = new VaultPort();
    adapter.failLiveWrite = true;
    const failed = await replaceVaultTOCWithJournal(adapter, path, next).then(() => false, () => true);
    if (!failed || !adapter.files.has(pending)) {
        throw new Error("The recovery record must remain available after interrupted overwrite");
    }
    assertBytes(await readRecoverableVaultTOC(adapter, path), current);
    adapter.failLiveWrite = false;
    await settleVaultTOCJournal(adapter, path);
    assertBytes(await adapter.readBinary(path), current);
    await replaceVaultTOCWithJournal(adapter, path, next);
    assertBytes(await readRecoverableVaultTOC(adapter, path), next);
    if (adapter.files.has(pending)) {
        throw new Error("Completed replacement should clear the journal");
    }
});

Deno.test("a fully saved catalogue remains current after interrupted journal cleanup", async () => {
    const adapter = new VaultPort();
    adapter.failCleanup = true;
    const failed = await replaceVaultTOCWithJournal(adapter, path, next).then(() => false, () => true);
    if (!failed) {
        throw new Error("The interrupted cleanup was not exercised");
    }
    assertBytes(await readRecoverableVaultTOC(adapter, path), next);
    adapter.failCleanup = false;
    await settleVaultTOCJournal(adapter, path);
    assertBytes(await adapter.readBinary(path), next);
});
