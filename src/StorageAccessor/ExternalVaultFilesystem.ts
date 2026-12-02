import type { Stat } from "obsidian";
import { StorageAccessor } from "./StorageAccessor.ts";
import { FileType, StorageAccessorTypes } from "./storage-accessor-types.ts";
import { toArrayBuffer } from "../util.ts";

type DesktopPathAPI = {
    sep: string;
    normalize: (path: string) => string;
    resolve: (...paths: string[]) => string;
};

type DesktopFileStat = {
    isDirectory: () => boolean;
    isFile: () => boolean;
};

type FsFileHandle = {
    writeFile: (data: string | Uint8Array<ArrayBuffer>) => Promise<unknown>;
    close: () => Promise<unknown>;
};

type FsAPI = {
    mkdir: (path: string, options: { recursive: true }) => Promise<unknown>;
    open: (path: string, flags: string) => Promise<FsFileHandle>;
    writeFile: (path: string, data: Uint8Array<ArrayBuffer>) => Promise<unknown>;
    readFile: (path: string) => Promise<Uint8Array<ArrayBufferLike>>;
    rename: (oldPath: string, newPath: string) => Promise<unknown>;
    stat: (path: string) => Promise<DesktopFileStat>;
    rm: (path: string, options: { force: true }) => Promise<unknown>;
};

type DesktopFileSystemAdapter = {
    path: DesktopPathAPI;
    basePath: string;
    fsPromises: FsAPI;
};

type FileSystemError = {
    code?: string;
};

function hasFileSystemCode(error: unknown, code: string): boolean {
    return typeof error == "object" && error !== null && (error as FileSystemError).code === code;
}

export class ExternalVaultFilesystem extends StorageAccessor {
    type = StorageAccessorTypes.EXTERNAL;

    private get desktopAdapter(): DesktopFileSystemAdapter {
        return this.app.vault.adapter as unknown as DesktopFileSystemAdapter;
    }

    get sep(): string {
        return this.desktopAdapter.path.sep;
    }
    get fsPromises(): FsAPI {
        return this.desktopAdapter.fsPromises;
    }

    async createFolder(absolutePath: string): Promise<void> {
        await this.fsPromises.mkdir(absolutePath, { recursive: true });
    }

    override async ensureDirectory(fullPath: string) {
        const delimiter = this.sep;
        const pathElements = fullPath.split(delimiter);
        pathElements.pop();
        const mkPath = pathElements.join(delimiter);
        return await this.createFolder(mkPath);
    }

    async _writeBinary(fullPath: string, data: ArrayBuffer) {
        try {
            await this.fsPromises.writeFile(fullPath, new Uint8Array(data));
            return true;
        } catch {
            return false;
        }
    }

    async _readBinary(path: string): Promise<ArrayBuffer | false> {
        const buffer = await this.fsPromises.readFile(path);
        return toArrayBuffer(buffer);
    }

    private async readStoredBinaryOrMissing(path: string): Promise<Uint8Array<ArrayBufferLike> | null> {
        try {
            return await this.fsPromises.readFile(path);
        } catch (error) {
            if (hasFileSystemCode(error, "ENOENT")) return null;
            throw error;
        }
    }

    override async readVersionedTOC(path: string, mode: "decoded" | "raw" = "decoded"): Promise<{ content: ArrayBuffer | null; revision: string | null }> {
        const stored = await this.readStoredBinaryOrMissing(path);
        if (stored === null) return { content: null, revision: null };
        const bytes = toArrayBuffer(stored);
        return {
            content: mode === "raw" ? bytes : await this.decodeBinaryForStorage(bytes),
            revision: await this.revisionForStoredBinary(stored),
        };
    }

    override async writeVersionedTOC(path: string, data: ArrayBuffer, revision: string | null): Promise<void> {
        await this.ensureDirectory(path);
        const lockPath = path + ".diffzip-lock";
        const ownerToken = crypto.randomUUID();
        let lockAcquired = false;
        let lockHandle: FsFileHandle | undefined;
        let temporaryHandle: FsFileHandle | undefined;
        let temporaryPath: string | undefined;
        let temporaryMayExist = false;
        let operationFailed = false;
        let operationError: unknown;
        let cleanupError: Error | undefined;

        try {
            try {
                lockHandle = await this.fsPromises.open(lockPath, "wx");
                lockAcquired = true;
            } catch (error) {
                if (hasFileSystemCode(error, "EEXIST")) {
                    throw new Error(
                        "TOC publication is blocked by the existing lock file at " + lockPath +
                        ". Wait for an active writer to finish; if none is active, remove the stale lock file manually and retry.",
                    );
                }
                throw error;
            }

            await lockHandle.writeFile(ownerToken);
            await lockHandle.close();
            lockHandle = undefined;

            const current = await this.readStoredBinaryOrMissing(path);
            const currentRevision = current === null
                ? null
                : await this.revisionForStoredBinary(current);
            if (currentRevision !== revision) {
                throw new Error("The TOC changed after it was read. Re-read it before publishing a new version.");
            }

            const stored = await this.encodeBinaryForStorage(data);
            temporaryPath = path + ".diffzip-" + ownerToken + ".tmp";
            temporaryHandle = await this.fsPromises.open(temporaryPath, "wx");
            temporaryMayExist = true;
            await temporaryHandle.writeFile(new Uint8Array(stored));
            await temporaryHandle.close();
            temporaryHandle = undefined;
            await this.fsPromises.rename(temporaryPath, path);
            temporaryMayExist = false;
        } catch (error) {
            operationFailed = true;
            operationError = error;
        } finally {
            if (lockHandle) {
                try {
                    await lockHandle.close();
                } catch (error) {
                    cleanupError ??= error instanceof Error ? error : new Error(String(error));
                }
            }
            if (temporaryHandle) {
                try {
                    await temporaryHandle.close();
                } catch (error) {
                    cleanupError ??= error instanceof Error ? error : new Error(String(error));
                }
            }
            if (temporaryMayExist && temporaryPath) {
                try {
                    await this.fsPromises.rm(temporaryPath, { force: true });
                } catch (error) {
                    if (!hasFileSystemCode(error, "ENOENT")) cleanupError ??= error instanceof Error ? error : new Error(String(error));
                }
            }
            if (lockAcquired) {
                try {
                    const lockData = await this.fsPromises.readFile(lockPath);
                    const lockOwner = new TextDecoder("utf-8", { fatal: true }).decode(toArrayBuffer(lockData));
                    if (lockOwner === ownerToken) {
                        await this.fsPromises.rm(lockPath, { force: true });
                    }
                } catch (error) {
                    if (!hasFileSystemCode(error, "ENOENT")) cleanupError ??= error instanceof Error ? error : new Error(String(error));
                }
            }
        }

        if (operationFailed) throw operationError;
        if (cleanupError) throw cleanupError;
    }

    async deleteBinary(path: string): Promise<boolean> {
        try {
            await this.fsPromises.rm(path, { force: true });
            return true;
        } catch {
            return false;
        }
    }

    async checkType(path: string): Promise<FileType> {
        try {
            const stat = await this.fsPromises.stat(path);
            if (stat.isDirectory()) return FileType.Folder;
            if (stat.isFile()) return FileType.File;
            // If it is not file or folder, then it is missing.
            // This is not possible in normal cases.
            return FileType.Missing;
        } catch {
            return FileType.Missing;
        }
    }

    normalizePath(path: string): string {
        const { path: f, basePath } = this.desktopAdapter;
        const normalizedPath = f.normalize(path);
        return f.resolve(basePath, normalizedPath);
    }

    async stat(_path: string): Promise<false | Stat> {
        await Promise.resolve();
        //
        // It is not used on external vault for `backup` accessing. If we want to use this for `vaultAccess`, uncomment and test this.
        //
        // const nPath = this.normalizePath(path);
        // const stat = await this.fsPromises.stat(nPath).catch(() => false as false);
        // if (!stat) return false;
        // return {
        //     type: stat.isDirectory() ? "folder" : "file",
        //     mtime: stat.mtime.getTime(),
        //     ctime: stat.ctime.getTime(),
        //     size: stat.size,
        // };
        throw new Error("Unsupported operation.");
    }
}
