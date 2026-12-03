import { posix } from "node:path";
import { describe, expect, it, vi } from "vitest";

const normalizePathMock = vi.hoisted(() => vi.fn((path: string) => path));
const requestUrlMock = vi.hoisted(() => vi.fn());
vi.mock("obsidian", () => ({
    normalizePath: normalizePathMock,
    requestUrl: requestUrlMock,
}));

import { DirectVault } from "../../src/StorageAccessor/DirectVault.ts";
import type { StorageAccessorHost } from "../../src/StorageAccessor/storage-accessor-types.ts";

function arrayBuffer(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
}

type MemoryAdapterOptions = {
    beforeProcess?: () => Promise<void>;
    beforeNativeRename?: () => Promise<void>;
    statError?: Error;
    readError?: Error;
    nativeFileSystem?: boolean;
    failNativeRename?: boolean;
    nativeRenameCalls?: Array<[string, string]>;
};

function createStorage(
    passphraseOfZip = "",
    options: MemoryAdapterOptions = {},
    files = new Map<string, Uint8Array<ArrayBuffer>>(),
): { storage: DirectVault; adapter: Record<string, unknown>; files: Map<string, Uint8Array<ArrayBuffer>> } {
    const adapter = {
        mkdir: async (_path: string) => undefined,
        exists: async (path: string) => files.has(path),
        stat: async (path: string) => {
            if (options.statError) throw options.statError;
            const bytes = files.get(path);
            if (!bytes) return null;
            return { type: "file", mtime: 0, ctime: 0, size: bytes.byteLength };
        },
        readBinary: async (path: string) => {
            if (options.readError) throw options.readError;
            const bytes = files.get(path);
            if (!bytes) throw new Error("missing file");
            return new Uint8Array(bytes).buffer;
        },
        process: async (path: string, update: (current: string) => string) => {
            const bytes = files.get(path);
            if (!bytes) throw new Error("missing file");
            const current = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            if (options.beforeProcess) await options.beforeProcess();
            const next = update(current);
            files.set(path, new TextEncoder().encode(next));
            return next;
        },
        writeBinary: async (path: string, data: ArrayBuffer) => {
            files.set(path, new Uint8Array(data.slice(0)));
        },
        rename: async (oldPath: string, newPath: string) => {
            if (files.has(newPath)) throw new Error("Destination file already exists!");
            const bytes = files.get(oldPath);
            if (!bytes) throw new Error("missing staged file");
            files.set(newPath, new Uint8Array(bytes));
            files.delete(oldPath);
        },
        remove: async (path: string) => {
            files.delete(path);
        },
    };
    if (options.nativeFileSystem) {
        Object.assign(adapter, {
            path: posix,
            getFullPath: (path: string) => "/vault/" + path,
            fsPromises: {
                realpath: async (path: string) => path,
                open: async (path: string, flags: string) => {
                    const relativePath = path.slice("/vault/".length);
                    if (flags === "wx" && files.has(relativePath)) {
                        throw Object.assign(new Error("file exists"), { code: "EEXIST" });
                    }
                    files.set(relativePath, new Uint8Array());
                    return {
                        writeFile: async (data: string | Uint8Array<ArrayBuffer>) => {
                            const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
                            files.set(relativePath, bytes);
                        },
                        close: async () => undefined,
                    };
                },
                readFile: async (path: string) => {
                    const bytes = files.get(path.slice("/vault/".length));
                    if (!bytes) {
                        throw Object.assign(new Error("missing file"), { code: "ENOENT" });
                    }
                    return new Uint8Array(bytes);
                },
                rename: async (oldPath: string, newPath: string) => {
                    options.nativeRenameCalls?.push([oldPath, newPath]);
                    await options.beforeNativeRename?.();
                    if (options.failNativeRename) throw new Error("native rename failed");
                    const oldRelativePath = oldPath.slice("/vault/".length);
                    const newRelativePath = newPath.slice("/vault/".length);
                    const bytes = files.get(oldRelativePath);
                    if (!bytes) throw new Error("missing staged file");
                    files.set(newRelativePath, new Uint8Array(bytes));
                    files.delete(oldRelativePath);
                },
                rm: async (path: string, _options: { force: true }) => {
                    files.delete(path.slice("/vault/".length));
                },
            },
        });
    }
    const plugin = {
        app: { vault: { adapter } },
        settings: { passphraseOfZip },
    } as unknown as StorageAccessorHost;

    return { storage: new DirectVault(plugin), adapter, files };
}

describe("DirectVault versioned TOC storage", () => {
    it("treats stat-null as absence and propagates stat and binary read failures", async () => {
        const options: MemoryAdapterOptions = {};
        const { storage } = createStorage("", options);
        await expect(storage.readVersionedTOC("toc.json")).resolves.toEqual({ content: null, revision: null });
        await storage.writeVersionedTOC("toc.json", arrayBuffer("catalogue"), null);

        options.statError = new Error("stat failed");
        await expect(storage.readVersionedTOC("toc.json")).rejects.toThrow("stat failed");
        options.statError = undefined;
        options.readError = new Error("binary read failed");
        await expect(storage.readVersionedTOC("toc.json")).rejects.toThrow("binary read failed");
    });

    it("preserves the encrypted TOC bytes and returns a stable stored-byte revision", async () => {
        const { storage, files } = createStorage("secret");
        await storage.writeVersionedTOC("toc.json", arrayBuffer("catalogue"), null);

        const stored = files.get("toc.json");
        expect(stored).toBeDefined();
        expect(new TextDecoder().decode(stored!.subarray(0, 8))).toBe("Salted__");

        const first = await storage.readVersionedTOC("toc.json");
        const second = await storage.readVersionedTOC("toc.json");
        expect(first.revision).toBe(second.revision);
        expect([...new Uint8Array(first.content!)]).toEqual([...new TextEncoder().encode("catalogue")]);
    });

    it("uses the binary recovery journal for encrypted replacement without native filesystem access", async () => {
        const { storage, files } = createStorage("secret");
        await storage.writeVersionedTOC("toc.json", arrayBuffer("initial"), null);
        const observed = await storage.readVersionedTOC("toc.json");
        expect(observed.revision).not.toBeNull();

        await storage.writeVersionedTOC("toc.json", arrayBuffer("updated"), observed.revision);
        const current = await storage.readVersionedTOC("toc.json");
        expect([...new Uint8Array(current.content!)]).toEqual([...new TextEncoder().encode("updated")]);
        expect([...files.keys()].some((path) => path.endsWith(".diffzip-pending"))).toBe(false);
    });

    it("serialises publishers and rejects a second write from a stale revision", async () => {
        let startStagedWrite = () => {};
        let releaseStagedWrite = () => {};
        const stagedWriteStarted = new Promise<void>((resolve) => {
            startStagedWrite = resolve;
        });
        const stagedWriteGate = new Promise<void>((resolve) => {
            releaseStagedWrite = resolve;
        });
        const options: MemoryAdapterOptions = {};
        const { storage, adapter, files } = createStorage("", options);
        const secondStorage = new DirectVault({
            app: { vault: { adapter } },
            settings: { passphraseOfZip: "" },
        } as unknown as StorageAccessorHost);

        await storage.writeVersionedTOC("toc.json", arrayBuffer("initial"), null);
        const observed = await storage.readVersionedTOC("toc.json");
        expect(observed.revision).not.toBeNull();

        options.beforeProcess = async () => {
            startStagedWrite();
            await stagedWriteGate;
        };
        const first = storage.writeVersionedTOC("toc.json", arrayBuffer("first"), observed.revision);
        await stagedWriteStarted;
        const second = secondStorage.writeVersionedTOC("toc.json", arrayBuffer("second"), observed.revision);
        releaseStagedWrite();

        await expect(first).resolves.toBeUndefined();
        await expect(second).rejects.toThrow("changed after it was read");
        const final = await storage.readVersionedTOC("toc.json");
        expect([...new Uint8Array(final.content!)]).toEqual([...new TextEncoder().encode("first")]);
        expect([...files.keys()].some((path) => path.endsWith(".tmp"))).toBe(false);
    });

    it("keeps the live TOC and cleans the stage after native rename failure", async () => {
        const options: MemoryAdapterOptions = {
            nativeFileSystem: true,
        };
        const { storage, files } = createStorage("", options);
        await storage.writeVersionedTOC("toc.json", arrayBuffer("initial"), null);
        const observed = await storage.readVersionedTOC("toc.json");
        expect(observed.revision).not.toBeNull();
        const before = [...files.get("toc.json")!];
        options.failNativeRename = true;
        options.nativeRenameCalls = [];

        await expect(storage.writeVersionedTOC("toc.json", arrayBuffer("new"), observed.revision)).rejects.toThrow(
            "native rename failed",
        );
        expect([...files.get("toc.json")!]).toEqual(before);
        expect([...files.keys()].some((path) => path.endsWith(".tmp"))).toBe(false);
        expect(options.nativeRenameCalls).toHaveLength(1);
        expect(options.nativeRenameCalls![0][0].slice(0, options.nativeRenameCalls![0][0].lastIndexOf("/"))).toBe(
            options.nativeRenameCalls![0][1].slice(0, options.nativeRenameCalls![0][1].lastIndexOf("/")),
        );
    });

    it("checks a second desktop adapter revision after the first adapter publishes", async () => {
        const options: MemoryAdapterOptions = { nativeFileSystem: true };
        const { storage, files } = createStorage("", options);
        const other = createStorage("", { nativeFileSystem: true }, files).storage;
        const path = "toc.json";
        await storage.writeVersionedTOC(path, arrayBuffer("initial"), null);
        const { revision } = await other.readVersionedTOC(path);
        expect(revision).not.toBeNull();

        let signalRename = () => {};
        let allowRename = () => {};
        const renameStarted = new Promise<void>((resolve) => { signalRename = resolve; });
        const renameGate = new Promise<void>((resolve) => { allowRename = resolve; });
        options.beforeNativeRename = async () => {
            signalRename();
            await renameGate;
        };
        const publishing = storage.writeVersionedTOC(path, arrayBuffer("published history"), revision);
        let completion: Promise<unknown> = publishing;
        try {
            await Promise.race([renameStarted, publishing]);
            const racing = other.writeVersionedTOC(path, arrayBuffer("racing history"), revision);
            completion = Promise.all([publishing, expect(racing).rejects.toThrow("changed after it was read")]);

            await Promise.race([completion, new Promise<void>((resolve) => setTimeout(resolve, 0))]);
            expect([...files.keys()].some((name) => name.endsWith(".diffzip-lock"))).toBe(false);
        } finally {
            allowRename();
            await completion;
        }

        const saved = await other.readVersionedTOC(path);
        expect(new TextDecoder().decode(saved.content ?? undefined)).toBe("published history");
        expect([...files.keys()]).toEqual([path]);
    });
});

it("can explicitly reset an encrypted catalogue after the passphrase changes", async () => {
    const { storage } = createStorage("original fixture key", { nativeFileSystem: true });
    const path = "backupinfo.md";
    await storage.writeVersionedTOC(path, arrayBuffer("old catalogue"), null);
    storage.settings.passphraseOfZip = "new fixture key";
    await expect(storage.readVersionedTOC(path)).rejects.toThrow();
    const { revision } = await storage.readVersionedTOC(path, "raw");
    await storage.writeVersionedTOC(path, arrayBuffer("new catalogue"), revision);
    expect(new TextDecoder().decode((await storage.readVersionedTOC(path)).content ?? undefined)).toBe("new catalogue");
});
