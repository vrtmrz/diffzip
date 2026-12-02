// eslint-disable-next-line import/no-nodejs-modules -- Electron file reads return Node Buffers.
import { Buffer } from "node:buffer";
import { ExternalVaultFilesystem } from "./ExternalVaultFilesystem.ts";
import type { StorageAccessorHost } from "./storage-accessor-types.ts";

declare const Deno: {
    test: (name: string, fn: () => void | Promise<void>) => void;
};

function assertEquals<T>(actual: T, expected: T, message: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(message + "\nactual=" + JSON.stringify(actual) + "\nexpected=" + JSON.stringify(expected));
    }
}

function errorWithCode(code: string): Error & { code: string } {
    const error = new Error(code) as Error & { code: string };
    error.code = code;
    return error;
}

function arrayBuffer(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
}

async function assertRejects(operation: Promise<unknown>, expectedText: string) {
    try {
        await operation;
    } catch (error) {
        if (!(error instanceof Error) || !error.message.includes(expectedText)) {
            throw new Error("Unexpected rejection: " + String(error));
        }
        return;
    }
    throw new Error("Expected operation to reject with: " + expectedText);
}

type MemoryFsOptions = {
    holdLockWrite?: {
        started: () => void;
        wait: Promise<void>;
    };
    failRead?: Error;
    failRename?: boolean;
    renameCalls?: Array<[string, string]>;
};

function createExternalStorage(
    files: Map<string, Uint8Array<ArrayBuffer>>,
    options: MemoryFsOptions = {},
): { storage: ExternalVaultFilesystem; files: Map<string, Uint8Array<ArrayBuffer>> } {
    const fsPromises = {
        mkdir: async (_path: string, _options: { recursive: true }) => undefined,
        open: async (path: string, flags: string) => {
            if (flags === "wx" && files.has(path)) throw errorWithCode("EEXIST");
            files.set(path, new Uint8Array());
            return {
                writeFile: async (data: string | Uint8Array<ArrayBuffer>) => {
                    if (path.endsWith(".diffzip-lock") && options.holdLockWrite) {
                        options.holdLockWrite.started();
                        await options.holdLockWrite.wait;
                    }
                    const value = typeof data === "string" ? new TextEncoder().encode(data) : data;
                    files.set(path, new Uint8Array(value));
                },
                close: async () => undefined,
            };
        },
        writeFile: async (path: string, data: Uint8Array<ArrayBuffer>) => {
            files.set(path, new Uint8Array(data));
        },
        readFile: async (path: string) => {
            if (options.failRead) throw options.failRead;
            const data = files.get(path);
            if (data === undefined) throw errorWithCode("ENOENT");
            return new Uint8Array(data);
        },
        rename: async (oldPath: string, newPath: string) => {
            options.renameCalls?.push([oldPath, newPath]);
            if (options.failRename) throw new Error("rename failed");
            const data = files.get(oldPath);
            if (data === undefined) throw errorWithCode("ENOENT");
            files.set(newPath, new Uint8Array(data));
            files.delete(oldPath);
        },
        stat: async (path: string) => {
            if (!files.has(path)) throw errorWithCode("ENOENT");
            return {
                isDirectory: () => false,
                isFile: () => true,
            };
        },
        rm: async (path: string, _options: { force: true }) => {
            files.delete(path);
        },
    };
    const plugin = {
        app: {
            vault: {
                adapter: {
                    path: {
                        sep: "/",
                        normalize: (path: string) => path,
                        resolve: (...paths: string[]) => paths.join("/"),
                    },
                    basePath: "/vault",
                    fsPromises,
                },
            },
        },
        settings: { passphraseOfZip: "" },
    } as unknown as StorageAccessorHost;

    return { storage: new ExternalVaultFilesystem(plugin), files };
}

Deno.test("ExternalVaultFilesystem: reads only the visible Node Buffer bytes", async () => {
    const backing = Buffer.from([99, 1, 2, 3, 88]);
    const visible = backing.subarray(1, 4);
    const plugin = {
        app: {
            vault: {
                adapter: {
                    fsPromises: {
                        readFile: async () => visible,
                    },
                },
            },
        },
    } as unknown as StorageAccessorHost;
    const storage = new ExternalVaultFilesystem(plugin);

    const result = await storage._readBinary("archive.bin");
    if (result === false) throw new Error("Expected binary data");

    assertEquals([...new Uint8Array(result)], [1, 2, 3], "Buffer byte offset and length should be preserved");
});

Deno.test("ExternalVaultFilesystem: treats only ENOENT as absence", async () => {
    const path = "/vault/data/toc.json";
    const { storage } = createExternalStorage(new Map());
    assertEquals(
        await storage.readVersionedTOC(path),
        { content: null, revision: null },
        "A confirmed missing file should return nulls",
    );

    const failed = createExternalStorage(new Map(), { failRead: errorWithCode("EACCES") });
    await assertRejects(failed.storage.readVersionedTOC(path), "EACCES");
});

Deno.test("ExternalVaultFilesystem: does not remove a lock owned by another writer", async () => {
    const path = "/vault/data/toc.json";
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    files.set(path + ".diffzip-lock", new TextEncoder().encode("other-writer"));
    const { storage } = createExternalStorage(files);

    await assertRejects(storage.writeVersionedTOC(path, arrayBuffer("next"), null), "existing lock file");
    assertEquals(
        new TextDecoder().decode(files.get(path + ".diffzip-lock")),
        "other-writer",
        "A failed lock acquisition must not delete another writer's lock",
    );
    assertEquals(files.has(path), false, "A blocked publication must not write the TOC");
});

Deno.test("ExternalVaultFilesystem: rejects interleaving while a writer holds the lock", async () => {
    let signalLockWrite = () => {};
    let releaseLockWrite = () => {};
    const lockWriteStarted = new Promise<void>((resolve) => {
        signalLockWrite = resolve;
    });
    const lockWriteGate = new Promise<void>((resolve) => {
        releaseLockWrite = resolve;
    });
    const path = "/vault/data/toc.json";
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const { storage } = createExternalStorage(files, {
        holdLockWrite: { started: signalLockWrite, wait: lockWriteGate },
    });

    const first = storage.writeVersionedTOC(path, arrayBuffer("first"), null);
    await lockWriteStarted;
    await assertRejects(storage.writeVersionedTOC(path, arrayBuffer("second"), null), "existing lock file");
    assertEquals(files.has(path + ".diffzip-lock"), true, "The active writer's lock should remain");

    releaseLockWrite();
    await first;
    assertEquals([...new Uint8Array(files.get(path)!)], [...new TextEncoder().encode("first")], "The first writer should publish");
    assertEquals(files.has(path + ".diffzip-lock"), false, "The writer should release its own lock");
});

Deno.test("ExternalVaultFilesystem: compares revisions and keeps the live TOC on replacement failure", async () => {
    const path = "/vault/data/toc.json";
    const oldContent = new TextEncoder().encode("old");
    const files = new Map<string, Uint8Array<ArrayBuffer>>([[path, oldContent]]);
    const renameCalls: Array<[string, string]> = [];
    const options: MemoryFsOptions = { renameCalls };
    const { storage } = createExternalStorage(files, options);
    const before = [...files.get(path)!];
    const current = await storage.readVersionedTOC(path);

    await assertRejects(storage.writeVersionedTOC(path, arrayBuffer("stale"), "wrong-revision"), "changed after it was read");
    assertEquals([...files.get(path)!], before, "A stale revision should preserve the TOC");
    assertEquals(renameCalls.length, 0, "A stale revision should not stage a replacement");

    options.failRename = true;
    if (current.revision === null) throw new Error("Expected a stored TOC revision");
    await assertRejects(storage.writeVersionedTOC(path, arrayBuffer("new"), current.revision), "rename failed");
    assertEquals([...files.get(path)!], before, "A failed rename should preserve the live TOC");
    assertEquals([...files.keys()].some((name) => name.endsWith(".tmp")), false, "Failed replacement should remove its stage");
    assertEquals(files.has(path + ".diffzip-lock"), false, "Failed replacement should release its lock");

    const [stagedPath, targetPath] = renameCalls[0];
    assertEquals(stagedPath.slice(0, stagedPath.lastIndexOf("/")), targetPath.slice(0, targetPath.lastIndexOf("/")), "Replacement should use a same-directory stage");
});
