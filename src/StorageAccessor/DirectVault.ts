import { normalizePath, type DataAdapter, type Stat } from "obsidian";
import { StorageAccessor } from "./StorageAccessor.ts";
import { FileType, StorageAccessorTypes } from "./storage-accessor-types.ts";
import {
    readRecoverableVaultTOC,
    replaceVaultTOCWithJournal,
    settleVaultTOCJournal,
} from "./VaultTOCJournal.ts";
import { toArrayBuffer } from "../util.ts";

type NativeFileHandle = {
    writeFile: (data: Uint8Array<ArrayBuffer>) => Promise<unknown>;
    close: () => Promise<unknown>;
};

type NativeFileSystemPromises = {
    open: (path: string, flags: string) => Promise<NativeFileHandle>;
    rename: (oldPath: string, newPath: string) => Promise<unknown>;
    rm: (path: string, options: { force: true }) => Promise<unknown>;
};

type NativeVaultFileSystem = {
    getFullPath: (path: string) => string;
    fsPromises: NativeFileSystemPromises;
};

const pathWriteQueues = new WeakMap<object, Map<string, Promise<void>>>();

function getNativeFileSystem(adapter: DataAdapter): NativeVaultFileSystem | null {
    const candidate = adapter as unknown as {
        getFullPath?: (path: string) => string;
        fsPromises?: NativeFileSystemPromises;
    };
    const fsPromises = candidate.fsPromises;
    if (
        typeof candidate.getFullPath !== "function" ||
        !fsPromises ||
        typeof fsPromises.open !== "function" ||
        typeof fsPromises.rename !== "function" ||
        typeof fsPromises.rm !== "function"
    ) {
        return null;
    }
    return {
        getFullPath: candidate.getFullPath.bind(adapter),
        fsPromises,
    };
}

function decodeVaultText(data: Uint8Array<ArrayBufferLike>): string {
    const bytes = new Uint8Array(toArrayBuffer(data));
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const encoded = new TextEncoder().encode(text);
    if (encoded.length !== bytes.length || encoded.some((value, index) => value !== bytes[index])) {
        throw new Error("The unencrypted TOC is not valid UTF-8 text.");
    }
    return text;
}

function withSerializedPathWrite<T>(
    adapter: object,
    path: string,
    operation: () => Promise<T>,
): Promise<T> {
    let pathQueues = pathWriteQueues.get(adapter);
    if (!pathQueues) {
        pathQueues = new Map<string, Promise<void>>();
        pathWriteQueues.set(adapter, pathQueues);
    }

    const previous = pathQueues.get(path) ?? Promise.resolve();
    let releaseCurrent: () => void = () => {};
    const current = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
    });
    const queued = previous.then(() => current);
    pathQueues.set(path, queued);

    return previous.then(async () => {
        try {
            return await operation();
        } finally {
            releaseCurrent();
            if (pathQueues?.get(path) === queued) {
                pathQueues.delete(path);
            }
        }
    });
}

export class DirectVault extends StorageAccessor {
    type = StorageAccessorTypes.DIRECT;

    sep = "/"; // Always use / as separator on vault.

    normalizePath(path: string): string {
        return normalizePath(path);
    }

    async createFolder(absolutePath: string): Promise<void> {
        await this.app.vault.adapter.mkdir(absolutePath);
    }

    async checkType(path: string): Promise<FileType> {
        const existence = await this.app.vault.adapter.exists(path);
        if (!existence) return FileType.Missing;
        const stat = await this.app.vault.adapter.stat(path);
        if (stat && stat.type == "folder") return FileType.Folder;
        return FileType.File;
    }

    async _writeBinary(path: string, data: ArrayBuffer): Promise<boolean> {
        try {
            await this.app.vault.adapter.writeBinary(path, data);
            return true;
        } catch {
            return false;
        }
    }

    async _readBinary(path: string) {
        if (!(await this.isFileExists(path))) return false;
        return this.app.vault.adapter.readBinary(path);
    }

    override async readVersionedTOC(path: string, mode: "decoded" | "raw" = "decoded"): Promise<{ content: ArrayBuffer | null; revision: string | null }> {
        const stored = await readRecoverableVaultTOC(this.app.vault.adapter, path);
        if (stored === null) return { content: null, revision: null };

        return {
            content: mode === "raw" ? stored : await this.decodeBinaryForStorage(stored),
            revision: await this.revisionForStoredBinary(new Uint8Array(stored)),
        };
    }

    override async readTOC(path: string): Promise<ArrayBuffer | false> {
        const result = await this.readVersionedTOC(path);
        return result.content ?? false;
    }

    override async writeVersionedTOC(path: string, data: ArrayBuffer, revision: string | null): Promise<void> {
        const adapter = this.app.vault.adapter;

        await withSerializedPathWrite(adapter, path, async () => {
            await this.ensureDirectory(path);
            await settleVaultTOCJournal(adapter, path);

            const currentStored = await readRecoverableVaultTOC(adapter, path);
            const currentRevision = currentStored === null
                ? null
                : await this.revisionForStoredBinary(new Uint8Array(currentStored));
            if (currentRevision !== revision) {
                throw new Error("The TOC changed after it was read. Re-read it before publishing a new version.");
            }

            const stored = await this.encodeBinaryForStorage(data);
            if (currentStored === null) {
                await this.createMissingTOC(adapter, path, stored);
                return;
            }

            const nativeFileSystem = getNativeFileSystem(adapter);
            if (nativeFileSystem) {
                await this.replaceExistingTOCWithNativeRename(nativeFileSystem, path, stored);
                return;
            }

            if (!this.isLocal && this.settings.passphraseOfZip) {
                await replaceVaultTOCWithJournal(adapter, path, stored);
                return;
            }

            const previousText = decodeVaultText(new Uint8Array(currentStored));
            const nextText = decodeVaultText(new Uint8Array(stored));
            await adapter.process(path, (currentText) => {
                if (currentText !== previousText) {
                    throw new Error("The TOC changed after it was read. Re-read it before publishing a new version.");
                }
                return nextText;
            });
        });
    }

    private async createMissingTOC(adapter: DataAdapter, path: string, data: ArrayBuffer): Promise<void> {
        const temporaryPath = path + ".diffzip-" + crypto.randomUUID() + ".tmp";
        let temporaryMayExist = false;
        try {
            temporaryMayExist = true;
            await adapter.writeBinary(temporaryPath, data);
            await adapter.rename(temporaryPath, path);
            temporaryMayExist = false;
        } finally {
            if (temporaryMayExist) {
                try {
                    await adapter.remove(temporaryPath);
                } catch {
                    // Keep the original publication error if staged-file cleanup also fails.
                }
            }
        }
    }

    private async replaceExistingTOCWithNativeRename(
        nativeFileSystem: NativeVaultFileSystem,
        path: string,
        data: ArrayBuffer,
    ): Promise<void> {
        const { fsPromises } = nativeFileSystem;
        const temporaryPath = path + ".diffzip-" + crypto.randomUUID() + ".tmp";
        const fullTemporaryPath = nativeFileSystem.getFullPath(temporaryPath);
        const fullTargetPath = nativeFileSystem.getFullPath(path);
        let fileHandle: NativeFileHandle | undefined;
        let temporaryMayExist = false;
        try {
            fileHandle = await fsPromises.open(fullTemporaryPath, "wx");
            temporaryMayExist = true;
            await fileHandle.writeFile(new Uint8Array(data));
            await fileHandle.close();
            fileHandle = undefined;
            await fsPromises.rename(fullTemporaryPath, fullTargetPath);
            temporaryMayExist = false;
        } finally {
            if (fileHandle) {
                try {
                    await fileHandle.close();
                } catch {
                    // Preserve the original publication error.
                }
            }
            if (temporaryMayExist) {
                try {
                    await fsPromises.rm(fullTemporaryPath, { force: true });
                } catch {
                    // Preserve the original publication error.
                }
            }
        }
    }

    async deleteBinary(path: string): Promise<boolean> {
        try {
            if (!(await this.isFileExists(path))) return true;
            await this.app.vault.adapter.remove(path);
            return true;
        } catch {
            return false;
        }
    }

    async stat(path: string): Promise<false | Stat> {
        const stat = await this.app.vault.adapter.stat(path);
        if (!stat) return false;
        return stat;
    }
}
