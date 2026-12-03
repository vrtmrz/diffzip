import { InfoFile, type FileInfos } from "./types.ts";

type StoredCatalogue = {
    content: ArrayBuffer | null;
    revision: string | null;
};

export interface CatalogueStorage {
    readVersionedTOC(path: string): Promise<StoredCatalogue>;
    writeVersionedTOC(path: string, data: ArrayBuffer, revision: string | null): Promise<void>;
}

export interface BackupCatalogue {
    readonly toc: FileInfos;
    verify(): Promise<void>;
    publish(nextToc: FileInfos): Promise<void>;
}

export function chooseEmbeddedCatalogueName(filenames: Iterable<string>): string {
    const rootNames = new Set(Array.from(filenames, (path) => path.split("/")[0].toLowerCase()));
    let name = InfoFile;
    for (let index = 1; rootNames.has(name.toLowerCase()); index++) {
        name = `diffzip-backupinfo-${index}.md`;
    }
    return name;
}

export function encodeCatalogue(toc: FileInfos, serialize: (toc: FileInfos) => string): ArrayBuffer {
    const fence = "\x60\x60\x60";
    return new TextEncoder().encode(fence + "\n" + serialize(toc) + "\n" + fence + "\n").buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeCatalogue(content: ArrayBuffer, parse: (text: string) => unknown): FileInfos {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    const catalogue = parse(text.replace(/^\x60\x60\x60\r?$/gm, ""));
    if (!isRecord(catalogue) || Object.values(catalogue).some((entry) =>
        !isRecord(entry) || !Array.isArray(entry.history) || entry.history.some((revision: unknown) =>
            !isRecord(revision) || typeof revision.zipName !== "string" || typeof revision.modified !== "string"
        )
    )) {
        throw new Error("The backup catalogue could not be read. Check the backup destination before retrying.");
    }
    return catalogue as FileInfos;
}

function sameContent(first: ArrayBuffer, second: ArrayBuffer | null): boolean {
    if (second === null || first.byteLength !== second.byteLength) {
        return false;
    }
    const actual = new Uint8Array(second);
    return new Uint8Array(first).every((byte, index) => byte === actual[index]);
}

export async function openBackupCatalogue(
    storage: CatalogueStorage,
    path: string,
    parse: (text: string) => unknown,
    serialize: (toc: FileInfos) => string,
): Promise<BackupCatalogue> {
    const initial = await storage.readVersionedTOC(path);
    let revision = initial.revision;
    let toc = initial.content === null ? {} : decodeCatalogue(initial.content, parse);
    const catalogueChanged = () => new Error("The backup catalogue changed during this operation. Run it again.");

    return {
        get toc() {
            return toc;
        },
        async verify() {
            const current = await storage.readVersionedTOC(path);
            if (current.revision !== revision) {
                throw catalogueChanged();
            }
        },
        async publish(nextToc) {
            const data = encodeCatalogue(nextToc, serialize);
            try {
                await storage.writeVersionedTOC(path, data, revision);
            } catch (error) {
                // A failed response can arrive after the destination accepts the write.
                const current = await storage.readVersionedTOC(path).catch(() => null);
                if (current === null || !sameContent(data, current.content)) {
                    throw error;
                }
                revision = current.revision;
                toc = nextToc;
                return;
            }
            const current = await storage.readVersionedTOC(path);
            if (!sameContent(data, current.content)) {
                throw catalogueChanged();
            }
            revision = current.revision;
            toc = nextToc;
        },
    };
}
