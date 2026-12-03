import type { App } from "obsidian";
import type { StorageAccessor } from "./StorageAccessor/StorageAccessor.ts";
import { createSyncVault } from "./SyncVault.ts";
import { computeDigest } from "./util.ts";

const text = (value: string) => new TextEncoder().encode(value).buffer;
const path = "example.md";

function fixture(initial: ArrayBuffer) {
    const files = new Map([[path, initial]]);
    let lateEdit: ArrayBuffer | undefined;
    let concurrentFile: ArrayBuffer | undefined;
    const adapter = {
        exists: (path: string) => Promise.resolve(files.has(path)),
        readBinary: (path: string) => Promise.resolve(files.get(path)!),
        writeBinary: (path: string, data: ArrayBuffer) => {
            files.set(path, data);
            return Promise.resolve();
        },
        process: (path: string, replace: (value: string) => string) => {
            if (lateEdit) {
                files.set(path, lateEdit);
            }
            const updated = replace(new TextDecoder().decode(files.get(path)));
            files.set(path, text(updated));
            return Promise.resolve(updated);
        },
        rename: (source: string, destination: string) => {
            if (source === path && lateEdit) {
                files.set(source, lateEdit);
            }
            if (destination === path && concurrentFile) {
                files.set(destination, concurrentFile);
                concurrentFile = undefined;
            }
            if (files.has(destination)) {
                return Promise.reject(new Error("destination exists"));
            }
            files.set(destination, files.get(source)!);
            files.delete(source);
            return Promise.resolve();
        },
        remove: (path: string) => {
            files.delete(path);
            return Promise.resolve();
        },
    };
    const storage = {
        normalizePath: (path: string) => path,
        stat: (path: string) => Promise.resolve(files.has(path) ? { mtime: 1, type: "file" } : false),
        readBinary: adapter.readBinary,
    };
    return {
        files,
        sync: createSyncVault({ vault: { adapter } } as unknown as App, storage as unknown as StorageAccessor),
        saveBeforeReplace: (data: ArrayBuffer) => { lateEdit = data; },
        createBeforePlacement: (data: ArrayBuffer) => { concurrentFile = data; },
    };
}

async function assertRejected(operation: Promise<void>) {
    if (await operation.then(() => true, () => false)) {
        throw new Error("A write must refuse the stale or occupied target");
    }
}

Deno.test("Obsidian sync compares Markdown contents within the atomic text write", async () => {
    const initial = text("local before planning");
    const expected = await computeDigest(new Uint8Array(initial));
    const { files, sync, saveBeforeReplace } = fixture(initial);
    const lateEdit = text("draft saved after digest");
    saveBeforeReplace(lateEdit);
    await assertRejected(sync.replaceLocal(path, expected, text("pull"), 2));
    if (files.get(path) !== lateEdit) {
        throw new Error("The late edit was overwritten");
    }
});

Deno.test("binary sync restores a late edit captured when moving the existing file", async () => {
    const initial = new Uint8Array([255, 1]).buffer;
    const expected = await computeDigest(new Uint8Array(initial));
    const { files, sync, saveBeforeReplace } = fixture(initial);
    const lateEdit = new Uint8Array([255, 2]).buffer;
    saveBeforeReplace(lateEdit);
    await assertRejected(sync.replaceLocal(path, expected, new Uint8Array([255, 3]).buffer, 2));
    if (files.size !== 1 || files.get(path) !== lateEdit) {
        throw new Error("The late binary edit must be restored at its original path");
    }
});

Deno.test("binary sync keeps the previous bytes separately if another writer creates the original path", async () => {
    const initial = new Uint8Array([255, 1]).buffer;
    const expected = await computeDigest(new Uint8Array(initial));
    const { files, sync, createBeforePlacement } = fixture(initial);
    const replacement = new Uint8Array([255, 2]).buffer;
    createBeforePlacement(replacement);
    await assertRejected(sync.replaceLocal(path, expected, new Uint8Array([255, 3]).buffer, 2));
    if (files.get(path) !== replacement || !Array.from(files.values()).includes(initial)) {
        throw new Error("The concurrent file and the previous file must both survive");
    }
});
