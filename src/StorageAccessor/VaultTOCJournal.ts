import type { DataAdapter } from "obsidian";
import { arrayBufferToBase64Single, base64ToArrayBuffer } from "octagonal-wheels/binary/base64";
import { computeDigest } from "../util.ts";

type VaultTOCStorage = Pick<DataAdapter, "stat" | "readBinary" | "writeBinary" | "rename" | "remove">;

const journalPath = (path: string) => path + ".diffzip-pending";
const digest = (data: ArrayBuffer) => computeDigest(new Uint8Array(data));

async function readOptionalFile(adapter: VaultTOCStorage, path: string): Promise<ArrayBuffer | null> {
    const stat = await adapter.stat(path);
    if (stat === null) {
        return null;
    }
    if (stat.type !== "file") {
        throw new Error(`Expected a file at ${path}.`);
    }
    return await adapter.readBinary(path);
}

async function readJournalState(adapter: VaultTOCStorage, path: string) {
    const pending = await readOptionalFile(adapter, journalPath(path));
    const live = await readOptionalFile(adapter, path);
    if (pending === null) {
        return { live, recover: null, pending: false };
    }
    const record: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending));
    if (!record || typeof record !== "object" || !("nextDigest" in record) || !("previous" in record) ||
        typeof record.nextDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.nextDigest) ||
        typeof record.previous !== "string") {
        throw new Error(`Could not read the backup catalogue recovery record at ${journalPath(path)}.`);
    }
    if (live && await digest(live) === record.nextDigest) {
        return { live, recover: null, pending: true };
    }
    return { live, recover: base64ToArrayBuffer(record.previous), pending: true };
}

export async function readRecoverableVaultTOC(adapter: VaultTOCStorage, path: string): Promise<ArrayBuffer | null> {
    const { live, recover } = await readJournalState(adapter, path);
    return recover ?? live;
}

async function verifySaved(adapter: VaultTOCStorage, path: string, expectedDigest: string): Promise<void> {
    const bytes = await readOptionalFile(adapter, path);
    if (!bytes || await digest(bytes) !== expectedDigest) {
        throw new Error(`Could not verify the backup catalogue written to ${path}.`);
    }
}

export async function settleVaultTOCJournal(adapter: VaultTOCStorage, path: string): Promise<void> {
    const { pending, recover } = await readJournalState(adapter, path);
    if (pending) {
        if (recover !== null) {
            await adapter.writeBinary(path, recover);
            await verifySaved(adapter, path, await digest(recover));
        }
        await adapter.remove(journalPath(path));
    }
}

// For adapters whose binary writes cannot atomically replace a file. The owner
// serialises writes and settles any previous journal before calling this.
export async function replaceVaultTOCWithJournal(adapter: VaultTOCStorage, path: string, data: ArrayBuffer): Promise<void> {
    const previous = await readOptionalFile(adapter, path);
    if (previous === null) {
        throw new Error(`The backup catalogue disappeared before it could be replaced: ${path}.`);
    }
    const nextDigest = await digest(data);
    const record = new TextEncoder().encode(JSON.stringify({
        previous: await arrayBufferToBase64Single(previous), nextDigest,
    })).buffer;
    const pending = journalPath(path);
    const stage = pending + "." + crypto.randomUUID() + ".tmp";
    try {
        await adapter.writeBinary(stage, record);
        await adapter.rename(stage, pending);
    } catch (error) {
        await adapter.remove(stage).catch(() => undefined);
        throw error;
    }
    await adapter.writeBinary(path, data);
    await verifySaved(adapter, path, nextDigest);
    await adapter.remove(pending);
}
