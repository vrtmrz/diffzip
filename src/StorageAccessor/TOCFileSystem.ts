type FileHandle = {
    writeFile(data: string | Uint8Array<ArrayBuffer>): Promise<unknown>;
    close(): Promise<unknown>;
};

export type TOCFileSystem = {
    open(path: string, flags: "wx"): Promise<FileHandle>;
    readFile(path: string): Promise<Uint8Array<ArrayBufferLike>>;
    rename(oldPath: string, newPath: string): Promise<unknown>;
    rm(path: string, options: { force: true }): Promise<unknown>;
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

async function writeAndClose(handle: FileHandle, data: string | Uint8Array<ArrayBuffer>): Promise<void> {
    try {
        await handle.writeFile(data);
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
    await handle.close();
}

async function removeOwnedLock(fs: TOCFileSystem, lockPath: string, ownerToken: string): Promise<void> {
    const lockBytes = await readTOCFile(fs, lockPath);
    if (lockBytes && new TextDecoder("utf-8", { fatal: true }).decode(lockBytes) === ownerToken) {
        try {
            await fs.rm(lockPath, { force: true });
        } catch (error) {
            if (!hasFileSystemCode(error, "ENOENT")) {
                throw error;
            }
        }
    }
}

export async function withTOCFileLock(fs: TOCFileSystem, path: string, publish: () => Promise<void>): Promise<void> {
    const lockPath = path + ".diffzip-lock";
    const ownerToken = crypto.randomUUID();
    let lockHandle: FileHandle;
    try {
        lockHandle = await fs.open(lockPath, "wx");
    } catch (error) {
        if (hasFileSystemCode(error, "EEXIST")) {
            throw new Error(
                `TOC publication is blocked by the existing lock file at ${lockPath}. ` +
                "Wait for an active writer to finish. If no writer is active, remove the stale lock file manually and retry.",
            );
        }
        throw error;
    }

    try {
        await writeAndClose(lockHandle, ownerToken);
        await publish();
    } catch (error) {
        await removeOwnedLock(fs, lockPath, ownerToken).catch(() => undefined);
        throw error;
    }
    await removeOwnedLock(fs, lockPath, ownerToken);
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
