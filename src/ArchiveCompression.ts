import { Archiver } from "./Archive.ts";
import type { XByteArray } from "./types.ts";

export type ArchiveInput = {
    filename: string;
    content: XByteArray;
    mtime: number;
};

export type ArchiveCompressor = (files: readonly ArchiveInput[]) => Promise<XByteArray>;

export const compressArchiveLocally: ArchiveCompressor = async (files) => {
    const archive = new Archiver();
    for (const file of files) {
        archive.addFile(file.content, file.filename, { mtime: file.mtime });
    }
    return await archive.finalize();
};
