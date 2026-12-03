// eslint-disable-next-line import/no-nodejs-modules -- Electron file reads return Node Buffers.
import { Buffer } from "node:buffer";
// eslint-disable-next-line import/no-nodejs-modules -- Match the desktop adapter's path API.
import { posix } from "node:path";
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
    beforeRename?: () => Promise<void>;
    canonicalPath?: (path: string) => string;
    readPaths?: string[];
    failRead?: Error;
    failRename?: boolean;
    renameCalls?: Array<[string, string]>;
};

function createExternalStorage(
    files: Map<string, Uint8Array<ArrayBuffer>>,
    options: MemoryFsOptions = {},
): { storage: ExternalVaultFilesystem; files: Map<string, Uint8Array<ArrayBuffer>> } {
    const resolvePath = (path: string) => options.canonicalPath?.(path) ?? path;
    const fsPromises = {
        realpath: async (path: string) => resolvePath(path),
        mkdir: async (_path: string, _options: { recursive: true }) => undefined,
        open: async (path: string, flags: string) => {
            const target = resolvePath(path);
            if (flags === "wx" && files.has(target)) throw errorWithCode("EEXIST");
            files.set(target, new Uint8Array());
            return {
                writeFile: async (data: string | Uint8Array<ArrayBuffer>) => {
                    const value = typeof data === "string" ? new TextEncoder().encode(data) : data;
                    files.set(target, new Uint8Array(value));
                },
                close: async () => undefined,
            };
        },
        writeFile: async (path: string, data: Uint8Array<ArrayBuffer>) => {
            files.set(resolvePath(path), new Uint8Array(data));
        },
        readFile: async (path: string) => {
            options.readPaths?.push(path);
            if (options.failRead) throw options.failRead;
            const data = files.get(resolvePath(path));
            if (data === undefined) throw errorWithCode("ENOENT");
            return new Uint8Array(data);
        },
        rename: async (oldPath: string, newPath: string) => {
            options.renameCalls?.push([oldPath, newPath]);
            await options.beforeRename?.();
            if (options.failRename) throw new Error("rename failed");
            const source = resolvePath(oldPath);
            const data = files.get(source);
            if (data === undefined) throw errorWithCode("ENOENT");
            files.set(resolvePath(newPath), new Uint8Array(data));
            files.delete(source);
        },
        stat: async (path: string) => {
            if (!files.has(resolvePath(path))) throw errorWithCode("ENOENT");
            return {
                isDirectory: () => false,
                isFile: () => true,
            };
        },
        rm: async (path: string, _options: { force: true }) => {
            files.delete(resolvePath(path));
        },
    };
    const plugin = {
        app: {
            vault: {
                adapter: {
                    path: posix,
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

Deno.test("ExternalVaultFilesystem: publishes with a legacy lock file present", async () => {
    const path = "/vault/data/toc.json";
    const lockPath = path + ".diffzip-lock";
    const files = new Map([[path, new Uint8Array(arrayBuffer("old"))], [lockPath, new Uint8Array(arrayBuffer("old-lock"))]]);
    const { storage } = createExternalStorage(files);
    const { revision } = await storage.readVersionedTOC(path);

    await storage.writeVersionedTOC(path, arrayBuffer("next"), revision);

    const { content } = await storage.readVersionedTOC(path);
    assertEquals(new TextDecoder().decode(content ?? undefined), "next", "The TOC should be published");
    assertEquals(new TextDecoder().decode(files.get(lockPath)), "old-lock", "The legacy file should remain untouched");
});

Deno.test("ExternalVaultFilesystem: serialises writers using different paths to the same TOC", async () => {
    let signalRename = () => {};
    let allowRename = () => {};
    const renameStarted = new Promise<void>((resolve) => {
        signalRename = resolve;
    });
    const renameGate = new Promise<void>((resolve) => {
        allowRename = resolve;
    });
    const path = "/vault/data/toc.json";
    const alias = "/alias/toc.json";
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const { storage } = createExternalStorage(files, {
        beforeRename: () => {
            signalRename();
            return renameGate;
        },
    });
    const readPaths: string[] = [];
    const { storage: other } = createExternalStorage(files, {
        canonicalPath: (path) => path.replace(/^\/alias(?=\/|$)/, "/vault/data"),
        readPaths,
    });

    const first = storage.writeVersionedTOC(path, arrayBuffer("first"), null);
    let completion: Promise<unknown> = first;
    try {
        await Promise.race([renameStarted, first]);
        const second = other.writeVersionedTOC(alias, arrayBuffer("second"), null);
        completion = Promise.all([first, assertRejects(second, "changed after it was read")]);

        await Promise.race([completion, new Promise<void>((resolve) => setTimeout(resolve, 0))]);
        assertEquals(readPaths, [], "The second writer should wait before checking the revision");
        assertEquals(
            [...files.keys()].some((name) => name.endsWith(".diffzip-lock")),
            false,
            "The first writer should use only a temporary replacement file",
        );
    } finally {
        allowRename();
        await completion;
    }

    const saved = await other.readVersionedTOC(alias);
    assertEquals(new TextDecoder().decode(saved.content ?? undefined), "first", "The first write should survive");
    await other.writeVersionedTOC(alias, arrayBuffer("first and second"), saved.revision);
    assertEquals(new TextDecoder().decode(files.get(path)), "first and second", "A fresh write should succeed");
    assertEquals([...files.keys()], [path], "Only the published TOC should remain");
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
    const [stagedPath, targetPath] = renameCalls[0];
    assertEquals(posix.dirname(stagedPath), posix.dirname(targetPath), "Replacement should use a same-directory stage");

    options.failRename = false;
    await storage.writeVersionedTOC(path, arrayBuffer("new"), current.revision);
    assertEquals(new TextDecoder().decode(files.get(path)), "new", "The next writer should proceed after a failure");
});
