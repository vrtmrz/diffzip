import { withLock } from "octagonal-wheels/concurrency/lock";

type FileHandle = {
    writeFile(data: Uint8Array<ArrayBuffer>): Promise<unknown>;
    close(): Promise<unknown>;
};

export type TOCFileSystem = {
    open(path: string, flags: "wx"): Promise<FileHandle>;
    readFile(path: string): Promise<Uint8Array<ArrayBufferLike>>;
    rename(oldPath: string, newPath: string): Promise<unknown>;
    rm(path: string, options: { force: true }): Promise<unknown>;
    realpath(path: string): Promise<string>;
};

export type TOCPathAPI = {
    dirname(path: string): string;
    basename(path: string): string;
};

function hasFileSystemCode(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export async function readTOCFile(fs: TOCFileSystem, path: string): Promise<Uint8Array<ArrayBufferLike> | null> {
    try {
        return await fs.readFile(path);
    } catch (error) {
        if (hasFileSystemCode(error, "ENOENT")) {
            return null;
        }
        throw error;
    }
}

async function writeAndClose(handle: FileHandle, data: Uint8Array<ArrayBuffer>): Promise<void> {
    try {
        await handle.writeFile(data);
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
    await handle.close();
}

export async function withTOCWriteLock(
    fs: TOCFileSystem,
    pathAPI: TOCPathAPI,
    path: string,
    publish: () => Promise<void>,
): Promise<void> {
    // The replacement operates on a directory entry. The parent also resolves when the TOC is absent.
    const directory = await fs.realpath(pathAPI.dirname(path));
    const key = JSON.stringify(["diffzip:toc-write", directory, pathAPI.basename(path)]);
    await withLock(key, publish);
}

export async function replaceTOCFile(fs: TOCFileSystem, path: string, data: ArrayBuffer): Promise<void> {
    const stage = `${path}.diffzip-${crypto.randomUUID()}.tmp`;
    const handle = await fs.open(stage, "wx");
    try {
        await writeAndClose(handle, new Uint8Array(data));
        await fs.rename(stage, path);
    } catch (error) {
        await fs.rm(stage, { force: true }).catch(() => undefined);
        throw error;
    }
}
