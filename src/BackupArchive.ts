import { Extractor } from "./Archive.ts";
import { pieces, toArrayBuffer } from "./util.ts";

interface ArchiveStorage {
    readonly sep: string;
    normalizePath(path: string): string;
    isExists(path: string): Promise<boolean>;
    readBinary(path: string): Promise<ArrayBuffer | false>;
}

export async function readBackupArchive(
    storage: ArchiveStorage,
    folder: string,
    archive: string,
    extractor: Extractor,
    onPart?: (path: string) => void,
): Promise<void> {
    if (!archive.endsWith(".zip") || /[\\/:]/.test(archive)) {
        throw new Error(`Invalid backup archive name: ${archive}`);
    }
    const base = storage.normalizePath(`${folder}${storage.sep}${archive}`);
    const paths: string[] = [];
    if (await storage.isExists(base)) {
        paths.push(base);
    } else {
        for (let part = 1; ; part++) {
            const path = `${base}.${String(part).padStart(3, "0")}`;
            if (!(await storage.isExists(path))) {
                break;
            }
            paths.push(path);
        }
    }
    if (paths.length === 0) {
        throw new Error(`Archived ZIP files were not found: ${archive}`);
    }
    for (const path of paths) {
        onPart?.(path);
        const content = await storage.readBinary(path);
        if (content === false) {
            throw new Error(`Could not read ${path}`);
        }
        for (const chunk of pieces(new Uint8Array(content), 1024 * 1024)) {
            extractor.addZippedContent(chunk);
        }
    }
    await extractor.finalise();
}

export async function readBackupMember(
    storage: ArchiveStorage,
    folder: string,
    archive: string,
    filename: string,
): Promise<ArrayBuffer> {
    let content: ArrayBuffer | undefined;
    const extractor = new Extractor((entry) => entry.name === filename, (_name, bytes) => {
        if (content !== undefined) {
            throw new Error(`The archive contains more than one entry for ${filename}.`);
        }
        content = toArrayBuffer(bytes);
        return Promise.resolve();
    });
    await readBackupArchive(storage, folder, archive, extractor);
    if (content === undefined) {
        throw new Error(`The archive does not contain ${filename}.`);
    }
    return content;
}
