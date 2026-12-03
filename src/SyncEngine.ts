/**
 * SyncEngine: Obsidian-agnostic sync execution logic.
 * Accepts duck-typed adapters so unit tests can use in-memory implementations.
 */

import { compressArchiveLocally, type ArchiveCompressor, type ArchiveInput } from "./ArchiveCompression.ts";
import { chooseEmbeddedCatalogueName, encodeCatalogue } from "./BackupCatalogue.ts";
import { writeBackupBatches } from "./FullBackup.ts";
import { planBatches, type ArchivedBatch, type PrepFile } from "./tasks.ts";
import { computeDigest, pieces, toArrayBuffer } from "./util.ts";
import { InfoFile, type FileInfos } from "./types.ts";
import {
    applySendBatchToToc,
    type SyncItem,
    type TocMap,
    type TocUpdate,
} from "./SyncPlanner.ts";

// ── Minimal adapters ───────────────────────────────────────────────

/** Local vault read/delete access */
export interface VaultReadAdapter {
    normalizePath(path: string): string;
    stat(path: string): Promise<{ mtime: number } | false>;
    readBinary(path: string): Promise<ArrayBuffer | false>;
}

/** Local vault write/delete access (for Fetch → delete local file) */
export interface VaultDeleteAdapter {
    deleteLocal(path: string): Promise<boolean>;
}

/** Remote backup storage access */
export interface BackupStorageAdapter {
    normalizePath(path: string): string;
    writeBinary(path: string, data: ArrayBuffer): Promise<boolean>;
    writeTOC(path: string, data: ArrayBuffer): Promise<boolean>;
    deleteBinary(path: string): Promise<boolean>;
}

/** ZIP extractor: given a zip name and list of files, writes extracted content to vault */
export interface ZipExtractAdapter {
    extract(zipName: string, files: string[]): Promise<void>;
}

export type SyncEngineOptions = {
    backupFolder: string;
    sep: string;
    maxFilesInZip: number;
    maxTotalSizeInZip: number; // bytes (0 = unlimited)
    maxSize: number; // bytes for ZIP split (0 = no split)
    /** Serialize an object as YAML text. Defaults to JSON.stringify for testability. */
    serializeYaml?: (obj: unknown) => string;
    publishToc?: (toc: FileInfos) => Promise<void>;
    throwIfCancelled?: () => void;
    compressArchive?: ArchiveCompressor;
};

export type SendItem = { filename: string; expectedDigest?: string };

export class PartialSendError extends Error {
    constructor(readonly publishedBatches: number, error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        super(`${reason}\nPreviously published ZIP batches: ${publishedBatches}.`);
        this.name = "PartialSendError";
    }
}

// ── executeFetch ───────────────────────────────────────────────────

export type FetchResult = {
    done: number;
    failed: string[];
};

export async function executeFetch(
    fetchItems: SyncItem[],
    extractor: ZipExtractAdapter,
    vaultDelete: VaultDeleteAdapter,
    onProgress?: (note: string) => void,
): Promise<FetchResult> {
    const zipFileMap = new Map<string, string[]>();
    const deleteFiles: string[] = [];

    for (const item of fetchItems) {
        if (item.operation === "Delete") {
            deleteFiles.push(item.filename);
        } else {
            const arr = zipFileMap.get(item.zipName) ?? [];
            arr.push(item.filename);
            zipFileMap.set(item.zipName, arr);
        }
    }

    let done = 0;
    const failed: string[] = [];

    for (const [zipName, files] of zipFileMap) {
        onProgress?.(`Extracting ${zipName}`);
        try {
            await extractor.extract(zipName, files);
            done += files.length;
        } catch {
            failed.push(...files);
        }
    }

    for (const filename of deleteFiles) {
        onProgress?.(`Deleting ${filename}`);
        try {
            await vaultDelete.deleteLocal(filename);
            done++;
        } catch {
            failed.push(filename);
        }
    }

    return { done, failed };
}

// ── executeSend ────────────────────────────────────────────────────

export type SendProgress = (note: string, publishedFiles: number) => void;

export type SendResult = {
    sentCount: number;
    oversizedFiles: string[];
};

export async function executeSend(
    sendItems: readonly SendItem[],
    vault: VaultReadAdapter,
    backup: BackupStorageAdapter,
    loadToc: () => Promise<TocMap>,
    makeZipName: (batchIndex: number) => string,
    options: SyncEngineOptions,
    onProgress?: SendProgress,
): Promise<SendResult> {
    const oversizedFiles: string[] = [];
    let missingCount = 0;
    let publishedFiles = 0;
    const reportProgress = (note: string) => onProgress?.(note, publishedFiles);
    const serializeYaml = options.serializeYaml ?? JSON.stringify;
    let toc = await loadToc();

    async function* prepareFiles(): AsyncGenerator<PrepFile | TocUpdate, void, void> {
        const active: Array<{ item: SendItem; path: string; mtime: number }> = [];
        for (const item of sendItems) {
            options.throwIfCancelled?.();
            const path = vault.normalizePath(item.filename);
            const stat = await vault.stat(path);
            if (stat) {
                active.push({ item, path, mtime: stat.mtime });
            } else if (item.expectedDigest !== undefined) {
                throw new Error(`Local file changed after planning: ${item.filename}`);
            } else {
                missingCount++;
                yield { kind: "missing", filename: item.filename, modifiedTime: Date.now() };
            }
        }
        for (const { item, path, mtime } of active) {
            options.throwIfCancelled?.();
            const content = await vault.readBinary(path);
            if (content === false) {
                throw new Error(`Could not read local file: ${item.filename}`);
            }
            const bytes = new Uint8Array(content);
            const digest = await computeDigest(bytes);
            if (item.expectedDigest !== undefined && item.expectedDigest !== digest) {
                throw new Error(`Local file changed after planning: ${item.filename}`);
            }
            const size = bytes.byteLength;
            if (options.maxTotalSizeInZip > 0 && size > options.maxTotalSizeInZip) {
                oversizedFiles.push(item.filename);
            }
            yield { filename: item.filename, content: bytes, mtime, digest, size };
        }
    }

    async function* packSendBatches(): AsyncGenerator<ArchivedBatch, void, void> {
        const planned = planBatches(prepareFiles(), options.maxFilesInZip, options.maxTotalSizeInZip);
        let batchIndex = 0;
        for await (const batch of planned) {
            options.throwIfCancelled?.();
            const zipName = makeZipName(batchIndex);
            const nextToc: FileInfos = applySendBatchToToc(toc, [
                ...batch.missingUpdates,
                ...batch.files.map(({ filename, digest, mtime }): TocUpdate => ({ kind: "file", filename, digest, mtime })),
            ], zipName, Date.now());
            toc = nextToc;
            reportProgress(`Compressing ${zipName}`);
            const files: ArchiveInput[] = [
                ...batch.files,
                {
                    filename: chooseEmbeddedCatalogueName(batch.files.map(({ filename }) => filename)),
                    content: new Uint8Array(encodeCatalogue(nextToc, serializeYaml)),
                    mtime: Date.now(),
                },
            ];
            const zipData = await (options.compressArchive ?? compressArchiveLocally)(files);
            yield { zipName, zipData, nextToc, batchIndex, fileCount: batch.files.length };
            batchIndex++;
        }
    }

    let writtenFiles: string[] = [];
    let publishedBatches = 0;
    const result = await writeBackupBatches(
        packSendBatches(),
        async ({ zipName, zipData }) => {
            writtenFiles = await writeSendArchive(zipName, zipData, backup, options, reportProgress);
        },
        async (nextToc, totalFiles) => {
            options.throwIfCancelled?.();
            if (options.publishToc) {
                await options.publishToc(nextToc);
            } else {
                const tocFilePath = backup.normalizePath(`${options.backupFolder}${options.sep}${InfoFile}`);
                if (!(await backup.writeTOC(tocFilePath, encodeCatalogue(nextToc, serializeYaml)))) {
                    await _rollback(writtenFiles, backup);
                    throw new Error("TOC update failed after writing the archive. ZIP files rolled back.");
                }
            }
            publishedBatches++;
            publishedFiles = totalFiles;
            reportProgress("Backup catalogue updated");
        },
        "per-batch",
    ).catch((error: unknown) => {
        if (publishedBatches > 0) {
            throw new PartialSendError(publishedBatches, error);
        }
        throw error;
    });
    return { sentCount: result.totalFiles + missingCount, oversizedFiles };
}

async function writeSendArchive(
    zipName: string,
    buf: Uint8Array<ArrayBuffer>,
    backup: BackupStorageAdapter,
    options: SyncEngineOptions,
    onProgress?: (note: string) => void,
): Promise<string[]> {
    const step = options.maxSize <= 0 ? buf.byteLength + 1 : options.maxSize;
    let pieceCount = buf.byteLength > step ? 1 : 0;
    const writtenFiles: string[] = [];
    for (const chunk of pieces(buf, step)) {
        options.throwIfCancelled?.();
        const suffix = pieceCount === 0 ? "" : "." + String(pieceCount).padStart(3, "0");
        const path = backup.normalizePath(`${options.backupFolder}${options.sep}${zipName}${suffix}`);
        pieceCount++;
        onProgress?.(`Writing ${path}`);
        if (!(await backup.writeBinary(path, toArrayBuffer(chunk)))) {
            await _rollback(writtenFiles, backup);
            throw new Error(`Creating ${path} failed`);
        }
        writtenFiles.push(path);
    }
    return writtenFiles;
}

async function _rollback(writtenFiles: string[], backup: BackupStorageAdapter): Promise<void> {
    for (const path of writtenFiles) {
        await backup.deleteBinary(path);
    }
}
